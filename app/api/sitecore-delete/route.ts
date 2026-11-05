import { sanitizeDeleteOperations } from "@/lib/delete-operations";
import {
  chunkOperations,
  extractErrorMessage,
  type IndexedOperation,
  type PushRecordResult,
} from "@/lib/push-batching";
import { sendBatch } from "@/lib/push-request";
import { buildIndexPushUrl, buildSitecoreHeaders, getSitecoreConfig } from "@/lib/sitecore-env";

/**
 * Removes documents from a push source.
 * SitecoreAI has no separate delete endpoint: deletes are `{ action: "delete", id, locale }` operations
 * sent to the same `/v1/index/{config_id}/push` endpoint as upserts, without a `fields` property.
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      operations?: unknown;
      // Position of each operation in the full delete list, so failures can be traced back to the input.
      recordIndexes?: number[];
      batchNumber?: number;
      indexId?: string;
    };

    const indexId = typeof body.indexId === "string" ? body.indexId.trim() : "";
    if (!indexId) {
      // Never fall back to SEARCH_INDEX_ID for a destructive call: the caller must name the index.
      return Response.json({ ok: false, message: "Select the index to delete from." }, { status: 400 });
    }

    const config = getSitecoreConfig(indexId);
    if (!config.baseUrl) {
      return Response.json({ ok: false, message: "Missing SitecoreAI base URL (SCAI_BASE_URL)." }, { status: 400 });
    }

    const { operations, errors } = sanitizeDeleteOperations(body.operations);
    if (errors.length > 0) {
      return Response.json(
        {
          ok: false,
          message: `Invalid delete operation at position ${errors[0].position + 1}: ${errors[0].message}`,
          errors,
        },
        { status: 400 },
      );
    }

    if (operations.length === 0) {
      return Response.json({ ok: false, message: "No documents were provided for deletion." }, { status: 400 });
    }

    const pushUrl = buildIndexPushUrl(config.baseUrl, indexId);
    const headers = buildSitecoreHeaders();

    const indexed: IndexedOperation[] = operations.map((operation, position) => ({
      recordIndex:
        Array.isArray(body.recordIndexes) && typeof body.recordIndexes[position] === "number"
          ? body.recordIndexes[position]
          : position,
      operation,
    }));

    // The UI already sends <= 50 operations per request; enforce the API limits here as well.
    const batches = chunkOperations(indexed);
    const results: PushRecordResult[] = [];

    for (const [position, batch] of batches.entries()) {
      const batchNumber = typeof body.batchNumber === "number" ? body.batchNumber : position + 1;
      results.push(...(await sendBatch(pushUrl, headers, batch, batchNumber)));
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
        message: extractErrorMessage(error instanceof Error ? error.message : error) ?? "Unable to delete documents from SitecoreAI.",
      },
      { status: 400 },
    );
  }
}
