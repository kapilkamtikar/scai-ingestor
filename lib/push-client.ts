// Browser-side runner that splits operations into API-sized batches, sends them to one of the
// app's API routes with limited concurrency, and builds a per-record report.

import { chunkOperations, type IndexedOperation, type PushRecordResult, type PushReport } from "./push-batching";

export async function sendOperationsInBatches({
  endpoint,
  operations,
  indexId,
  concurrency = 3,
  onProgress,
}: {
  /** App API route, e.g. "/api/sitecore-push" or "/api/sitecore-delete". */
  endpoint: string;
  operations: Array<Record<string, unknown>>;
  indexId: string;
  concurrency?: number;
  /** Called with the number of operations processed so far. */
  onProgress?: (processed: number) => void;
}): Promise<PushReport> {
  const startedAt = new Date();
  const indexed: IndexedOperation[] = operations.map((operation, recordIndex) => ({ recordIndex, operation }));
  // SitecoreAI accepts 1-50 operations and at most 512 KiB per request.
  const batches = chunkOperations(indexed);

  const results: PushRecordResult[] = [];
  let failedBatches = 0;
  let processed = 0;
  let nextBatch = 0;

  const runBatch = async (batch: IndexedOperation[], batchNumber: number) => {
    let batchResults: PushRecordResult[];

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operations: batch.map((item) => item.operation),
          recordIndexes: batch.map((item) => item.recordIndex),
          batchNumber,
          indexId,
        }),
      });

      const json = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        detail?: string;
        results?: PushRecordResult[];
      };

      if (!response.ok || !json.ok || !Array.isArray(json.results)) {
        throw new Error(json.detail ?? json.message ?? `Request failed with HTTP ${response.status}.`);
      }

      batchResults = json.results;
    } catch (error) {
      // The whole batch could not be sent: report every record in it as failed.
      const message = error instanceof Error ? error.message : "Request failed.";
      batchResults = batch.map((item) => ({
        recordIndex: item.recordIndex,
        id: String(item.operation.id ?? ""),
        locale: String(item.operation.locale ?? ""),
        succeeded: false,
        statusCode: 0,
        errorMessage: message,
        batch: batchNumber,
      }));
    }

    if (batchResults.some((result) => !result.succeeded)) {
      failedBatches += 1;
    }

    results.push(...batchResults);
    processed += batch.length;
    onProgress?.(processed);
  };

  const worker = async () => {
    while (nextBatch < batches.length) {
      const position = nextBatch;
      nextBatch += 1;
      await runBatch(batches[position], position + 1);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));

  const finishedAt = new Date();
  const failures = results.filter((result) => !result.succeeded).sort((a, b) => a.recordIndex - b.recordIndex);

  return {
    total: operations.length,
    succeeded: results.length - failures.length,
    failed: failures.length,
    batches: batches.length,
    failedBatches,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    failures,
  };
}

/** Triggers a browser download of the failed records as CSV. */
export function downloadCsv(csv: string, fileName: string) {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}
