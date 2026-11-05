// Looks up documents in a SitecoreAI search index by their push id (sc_item_id) and locale (sc_locale).
// The Ingestion API can only write, so existence is checked through the Search API
// (POST {edge}/v1/search with the x-sitecore-contextid header — the same call @sitecore-content-sdk/search makes).
// The Search API can't filter by id, so the index is paged through (500 documents per request) until every
// requested id is found or the scan limit is reached.

import type { DocumentKey } from "./ingestion";

export const DEFAULT_EDGE_URL = "https://edge-platform.sitecorecloud.io";
export const SEARCH_PAGE_SIZE = 500;
export const DEFAULT_MAX_SCAN = 20000;

export type FoundDocument = DocumentKey & { document: Record<string, unknown> };

export type LookupResult = {
  found: FoundDocument[];
  /** Keys that were checked and are not in the index. */
  missing: DocumentKey[];
  /** Keys that couldn't be checked because the scan limit was reached first. */
  unchecked: DocumentKey[];
  /** Documents scanned per locale ("" = no locale sent). */
  scanned: Record<string, { scanned: number; total: number }>;
};

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function documentKeyOf(document: Record<string, unknown>): { id: string; locale: string } {
  const id = document.sc_item_id ?? document.id;
  const locale = document.sc_locale ?? document.locale;
  return {
    id: id === undefined || id === null ? "" : String(id),
    locale: locale === undefined || locale === null ? "" : String(locale),
  };
}

function composite(id: string, locale: string) {
  return `${id}\u0000${locale.toLowerCase()}`;
}

export async function lookupDocuments({
  keys,
  indexId,
  contextId,
  edgeUrl = DEFAULT_EDGE_URL,
  maxScan = DEFAULT_MAX_SCAN,
  fetchImpl = fetch,
}: {
  keys: DocumentKey[];
  indexId: string;
  contextId: string;
  edgeUrl?: string;
  /** Maximum documents scanned per locale. */
  maxScan?: number;
  fetchImpl?: FetchLike;
}): Promise<LookupResult> {
  const url = `${edgeUrl.replace(/\/+$/, "")}/v1/search`;
  const byLocale = new Map<string, DocumentKey[]>();
  for (const key of keys) {
    const group = byLocale.get(key.locale) ?? [];
    group.push(key);
    byLocale.set(key.locale, group);
  }

  const result: LookupResult = { found: [], missing: [], unchecked: [], scanned: {} };

  for (const [locale, group] of byLocale) {
    const wanted = new Map(group.map((key) => [composite(key.id, key.locale), key]));
    let offset = 0;
    let total = 0;
    let complete = false;

    while (wanted.size > 0 && offset < maxScan) {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-sitecore-contextid": contextId },
        body: JSON.stringify({
          config: { id: indexId },
          limit: SEARCH_PAGE_SIZE,
          offset,
          query: { keyphrase: "" },
          sessionId: "",
          sort: { fields: [] },
          ...(locale ? { locale } : {}),
        }),
      });

      const text = await response.text();
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }

      if (!response.ok) {
        const detail =
          body && typeof body === "object"
            ? ((body as Record<string, unknown>).detail ?? (body as Record<string, unknown>).message ?? JSON.stringify(body))
            : String(body ?? "");
        throw new Error(`Search API returned HTTP ${response.status}${detail ? `: ${String(detail)}` : ""}`);
      }

      const page = body && typeof body === "object" ? (body as { content?: unknown; total?: unknown }) : {};
      const content = Array.isArray(page.content) ? (page.content as Array<Record<string, unknown>>) : [];
      total = typeof page.total === "number" ? page.total : 0;

      for (const document of content) {
        const key = documentKeyOf(document);
        // When no locale is sent, match on id alone.
        const match = locale
          ? wanted.get(composite(key.id, key.locale))
          : Array.from(wanted.values()).find((candidate) => candidate.id === key.id);
        if (match) {
          result.found.push({ id: match.id, locale: match.locale || key.locale, document });
          wanted.delete(composite(match.id, match.locale));
        }
      }

      offset += content.length;
      if (content.length === 0 || offset >= total) {
        complete = true;
        break;
      }
    }

    result.scanned[locale] = { scanned: offset, total };
    const remaining = Array.from(wanted.values());
    if (complete || wanted.size === 0) {
      result.missing.push(...remaining);
    } else {
      result.unchecked.push(...remaining);
    }
  }

  return result;
}
