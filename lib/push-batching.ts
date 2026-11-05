// Batching + reporting helpers for the SitecoreAI Ingestion API push endpoint.
// Documented limits: a push request may contain 1-50 operations and must not exceed 512 KiB.
// If either limit is exceeded the whole request is rejected, so loads are split client- and server-side.

export const MAX_OPERATIONS_PER_REQUEST = 50;
// Stay safely under the 512 KiB hard limit to leave room for headers/encoding differences.
export const MAX_REQUEST_BYTES = 500 * 1024;

const ENVELOPE_BYTES = byteLength('{"operations":[]}');

export type PushOperation = Record<string, unknown>;

/** One operation that was sent, tagged with its position in the full source data set. */
export type IndexedOperation = {
  /** 0-based position of the record in the full upload (matches the CSV/JSON record order). */
  recordIndex: number;
  operation: PushOperation;
};

export type PushRecordResult = {
  recordIndex: number;
  id: string;
  locale: string;
  succeeded: boolean;
  statusCode: number;
  errorMessage?: string;
  batch: number;
};

export type PushReport = {
  total: number;
  succeeded: number;
  failed: number;
  batches: number;
  failedBatches: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  failures: PushRecordResult[];
};

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Splits operations into batches that respect both the operation-count and payload-size limits.
 * A single operation that is larger than the size limit is placed in its own batch; it will be
 * rejected by SitecoreAI and reported as a failure rather than breaking the other batches.
 */
export function chunkOperations<T extends { operation: PushOperation } | PushOperation>(
  items: T[],
  maxOperations = MAX_OPERATIONS_PER_REQUEST,
  maxBytes = MAX_REQUEST_BYTES,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let size = ENVELOPE_BYTES;

  for (const item of items) {
    const operation = "operation" in item && item.operation && typeof item.operation === "object" ? item.operation : item;
    const itemBytes = byteLength(JSON.stringify(operation)) + 1; // +1 for the separating comma

    if (current.length > 0 && (current.length >= maxOperations || size + itemBytes > maxBytes)) {
      batches.push(current);
      current = [];
      size = ENVELOPE_BYTES;
    }

    current.push(item);
    size += itemBytes;
  }

  if (current.length > 0) {
    batches.push(current);
  }

  return batches;
}

export function operationId(operation: PushOperation): string {
  const value = operation.id ?? (operation.fields as Record<string, unknown> | undefined)?.id;
  return value === undefined || value === null ? "" : String(value);
}

export function operationLocale(operation: PushOperation): string {
  const value = operation.locale;
  return value === undefined || value === null ? "" : String(value);
}

type SitecoreOperationResult = {
  index?: number;
  key?: unknown;
  statusCode?: number;
  succeeded?: boolean;
  errorMessage?: string;
};

/**
 * Converts a SitecoreAI push response for one batch into per-record results.
 * - 200/207 with a `results` array: each entry maps back to the operation at `index`.
 * - 200 without results: every operation in the batch is treated as succeeded.
 * - Any other status: the whole batch was rejected, so every operation is reported as failed.
 */
export function buildBatchResults({
  batch,
  batchNumber,
  status,
  ok,
  body,
  fallbackError,
}: {
  batch: IndexedOperation[];
  batchNumber: number;
  status: number;
  ok: boolean;
  body: unknown;
  fallbackError?: string;
}): PushRecordResult[] {
  const base = (item: IndexedOperation) => ({
    recordIndex: item.recordIndex,
    id: operationId(item.operation),
    locale: operationLocale(item.operation),
    batch: batchNumber,
  });

  if (!ok) {
    const message = extractErrorMessage(body) ?? fallbackError ?? `Request rejected with HTTP ${status}.`;
    return batch.map((item) => ({ ...base(item), succeeded: false, statusCode: status, errorMessage: message }));
  }

  const results =
    body && typeof body === "object" && Array.isArray((body as { results?: unknown }).results)
      ? ((body as { results: SitecoreOperationResult[] }).results ?? [])
      : [];

  if (results.length === 0) {
    return batch.map((item) => ({ ...base(item), succeeded: true, statusCode: status }));
  }

  const byIndex = new Map<number, SitecoreOperationResult>();
  results.forEach((result, position) => {
    byIndex.set(typeof result.index === "number" ? result.index : position, result);
  });

  return batch.map((item, position) => {
    const result = byIndex.get(position);
    if (!result) {
      // SitecoreAI did not report on this operation; assume it was accepted with the batch status.
      return { ...base(item), succeeded: status < 300, statusCode: status };
    }

    const statusCode = typeof result.statusCode === "number" ? result.statusCode : status;
    const succeeded = typeof result.succeeded === "boolean" ? result.succeeded : statusCode < 300;

    return {
      ...base(item),
      succeeded,
      statusCode,
      ...(succeeded ? {} : { errorMessage: result.errorMessage || `Operation failed with status ${statusCode}.` }),
    };
  });
}

export function extractErrorMessage(body: unknown): string | undefined {
  if (!body) {
    return undefined;
  }
  if (typeof body === "string") {
    return body.trim() || undefined;
  }
  if (typeof body === "object") {
    const record = body as Record<string, unknown>;
    for (const key of ["detail", "message", "error", "title"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
      if (value && typeof value === "object") {
        return JSON.stringify(value);
      }
    }
  }
  return undefined;
}

/** CSV export of failed records for the downloadable report. */
export function failuresToCsv(failures: PushRecordResult[]): string {
  const escape = (value: unknown) => {
    const text = value === undefined || value === null ? "" : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };

  const header = ["record_number", "id", "locale", "batch", "status_code", "error_message"];
  const rows = failures.map((failure) =>
    [failure.recordIndex + 1, failure.id, failure.locale, failure.batch, failure.statusCode, failure.errorMessage ?? ""]
      .map(escape)
      .join(","),
  );

  return [header.join(","), ...rows].join("\r\n");
}
