import { buildCanonicalPushOperations } from "@/lib/ingestion";
import {
  chunkOperations,
  extractErrorMessage,
  type IndexedOperation,
  type PushRecordResult,
} from "@/lib/push-batching";
import { sendBatch } from "@/lib/push-request";
import { buildIndexPushUrl, buildPushOperations, buildSitecoreHeaders, getSitecoreConfig } from "@/lib/sitecore-env";

function normalizeDocuments(payload: unknown): Array<Record<string, unknown>> {
  if (!payload) {
    return [];
  }

  if (Array.isArray(payload)) {
    return payload.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
  }

  if (typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.documents)) {
      return record.documents.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
    }
    if (Array.isArray(record.items)) {
      return record.items.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
    }
    if (Array.isArray(record.operations)) {
      return record.operations
        .filter((item) => item && typeof item === "object")
        .map((item) => ({ ...(item as Record<string, unknown>), ...(item.fields && typeof item.fields === "object" ? (item.fields as Record<string, unknown>) : {}) })) as Array<Record<string, unknown>>;
    }
    return [record as Record<string, unknown>];
  }

  return [];
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      documents?: Array<Record<string, unknown>>;
      payload?: unknown;
      operations?: Array<Record<string, unknown>>;
      // Position of each operation in the full upload, so failures can be traced back to the source row.
      recordIndexes?: number[];
      // Batch number assigned by the caller (used in the report).
      batchNumber?: number;
      source?: string;
      operation?: string;
      indexId?: string;
    };

    const config = getSitecoreConfig(body.indexId ?? undefined);
    const documents = normalizeDocuments(body.documents ?? body.payload ?? []);

    if (!config.baseUrl || !config.indexId) {
      return Response.json(
        {
          ok: false,
          message: "Missing SitecoreAI base URL or index id.",
        },
        { status: 400 },
      );
    }

    if (!documents.length && !Array.isArray(body.operations)) {
      return Response.json(
        {
          ok: false,
          message: "No documents were provided for the push payload.",
        },
        { status: 400 },
      );
    }

    const authHeaders = buildSitecoreHeaders();
    const pushUrl = buildIndexPushUrl(config.baseUrl, config.indexId);
    const operations = Array.isArray(body.operations)
      ? body.operations
      : Array.isArray((body.payload as { operations?: Array<Record<string, unknown>> } | null)?.operations)
        ? ((body.payload as { operations?: Array<Record<string, unknown>> }).operations ?? [])
        : buildPushOperations(documents, { locale: "en" });

    // Deletes have their own route with stricter validation; never let one be turned into an upsert here.
    if (operations.some((item) => item && typeof item === "object" && (item as Record<string, unknown>).action === "delete")) {
      return Response.json(
        { ok: false, message: "Delete operations must be sent to /api/sitecore-delete." },
        { status: 400 },
      );
    }

    const normalizedOperations = operations.map((item) => {
      if (item && typeof item === "object" && "fields" in item && typeof item.fields === "object" && item.fields) {
        return item;
      }

      return buildCanonicalPushOperations([item as Record<string, unknown>])[0];
    });

    if (!normalizedOperations.length) {
      return Response.json({ ok: false, message: "No operations to push." }, { status: 400 });
    }

    const indexed: IndexedOperation[] = normalizedOperations.map((operation, position) => ({
      recordIndex: Array.isArray(body.recordIndexes) && typeof body.recordIndexes[position] === "number" ? body.recordIndexes[position] : position,
      operation: operation as Record<string, unknown>,
    }));

    // Callers should already send <= 50 operations per request, but enforce the limits here as well.
    const batches = chunkOperations(indexed);
    const results: PushRecordResult[] = [];

    for (const [position, batch] of batches.entries()) {
      const batchNumber = typeof body.batchNumber === "number" ? body.batchNumber : position + 1;
      results.push(...(await sendBatch(pushUrl, authHeaders, batch, batchNumber)));
    }

    const failures = results.filter((result) => !result.succeeded);

    return Response.json({
      ok: true,
      endpoint: pushUrl,
      total: results.length,
      succeeded: results.length - failures.length,
      failed: failures.length,
      requests: batches.length,
      results,
      ...(failures.length && failures.length === results.length ? { message: failures[0]?.errorMessage } : {}),
    });
  } catch (error) {
    return Response.json(
      {
        ok: false,
        message: extractErrorMessage(error instanceof Error ? error.message : error) ?? "Unable to push documents to SitecoreAI.",
      },
      { status: 400 },
    );
  }
}
