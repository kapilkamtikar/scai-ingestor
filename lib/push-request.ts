// Server-only: sends one batch of operations to the SitecoreAI push endpoint, with retries.
// Shared by /api/sitecore-push (upserts) and /api/sitecore-delete (deletes).

import { buildBatchResults, type IndexedOperation, type PushRecordResult } from "./push-batching";

const MAX_ATTEMPTS = 3;
// 503 is not retried: the ingestion API uses it for "ingestion disabled".
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 504]);

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postBatch(
  pushUrl: string,
  headers: HeadersInit,
  batch: IndexedOperation[],
): Promise<{ status: number; ok: boolean; body: unknown; networkError?: string }> {
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(pushUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ operations: batch.map((item) => item.operation) }),
      });

      const text = await response.text();
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // keep raw text
      }

      if (RETRYABLE_STATUS.has(response.status) && attempt < MAX_ATTEMPTS) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** (attempt - 1));
        continue;
      }

      return { status: response.status, ok: response.ok, body };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Network error while calling SitecoreAI.";
      if (attempt < MAX_ATTEMPTS) {
        await sleep(500 * 2 ** (attempt - 1));
      }
    }
  }

  return { status: 0, ok: false, body: null, networkError: lastError };
}

/** Sends one batch; if SitecoreAI says it's too large (413), splits it in half and retries each half. */
export async function sendBatch(
  pushUrl: string,
  headers: HeadersInit,
  batch: IndexedOperation[],
  batchNumber: number,
): Promise<PushRecordResult[]> {
  const result = await postBatch(pushUrl, headers, batch);

  if (result.status === 413 && batch.length > 1) {
    const middle = Math.ceil(batch.length / 2);
    const first = await sendBatch(pushUrl, headers, batch.slice(0, middle), batchNumber);
    const second = await sendBatch(pushUrl, headers, batch.slice(middle), batchNumber);
    return [...first, ...second];
  }

  return buildBatchResults({
    batch,
    batchNumber,
    status: result.status,
    ok: result.ok,
    body: result.body,
    fallbackError: result.networkError ?? (result.status === 413 ? "Record exceeds the 512 KiB request limit." : undefined),
  });
}
