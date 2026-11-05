import { toKeyString, type DocumentKey } from "@/lib/ingestion";
import { DEFAULT_EDGE_URL, lookupDocuments } from "@/lib/index-lookup";
import { getSitecoreConfig } from "@/lib/sitecore-env";

const MAX_KEYS = 5000;

/**
 * Checks which documents exist in a search index before (or after) deleting them.
 * Body: { indexId, keys: [{ id, locale }], contextId? }
 * `contextId` is the Sitecore context ID from the Marketplace host; local mode uses SITECORE_EDGE_CONTEXT_ID.
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { indexId?: unknown; keys?: unknown; contextId?: unknown };
    const indexId = typeof body.indexId === "string" ? body.indexId.trim() : "";
    if (!indexId) {
      return Response.json({ ok: false, message: "Select the index to check." }, { status: 400 });
    }

    const config = getSitecoreConfig(indexId);
    const contextId = (typeof body.contextId === "string" && body.contextId.trim()) || config.sitecoreContextId;
    if (!contextId) {
      return Response.json(
        { ok: false, message: "No Sitecore context ID is available for the Search API (set SITECORE_EDGE_CONTEXT_ID)." },
        { status: 400 },
      );
    }

    const keys: DocumentKey[] = Array.isArray(body.keys)
      ? body.keys
          .filter((key): key is Record<string, unknown> => Boolean(key) && typeof key === "object")
          .map((key) => ({ id: toKeyString(key.id), locale: toKeyString(key.locale) }))
          .filter((key) => key.id)
      : [];

    if (keys.length === 0) {
      return Response.json({ ok: false, message: "No IDs were provided to check." }, { status: 400 });
    }
    if (keys.length > MAX_KEYS) {
      return Response.json({ ok: false, message: `Check at most ${MAX_KEYS} IDs at a time.` }, { status: 400 });
    }

    const result = await lookupDocuments({
      keys,
      indexId,
      contextId,
      edgeUrl: process.env.SITECORE_EDGE_URL?.trim() || DEFAULT_EDGE_URL,
    });

    return Response.json({ ok: true, ...result });
  } catch (error) {
    return Response.json(
      { ok: false, message: error instanceof Error ? error.message : "Unable to check the index." },
      { status: 502 },
    );
  }
}
