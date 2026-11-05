import { describe, expect, it } from "vitest";
import { lookupDocuments } from "./index-lookup";

function fakeSearch(documentsByLocale: Record<string, Array<Record<string, unknown>>>, pageSize?: number) {
  const calls: Array<Record<string, unknown>> = [];
  const fetchImpl = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { offset: number; limit: number; locale?: string };
    calls.push(body);
    const all = documentsByLocale[body.locale ?? ""] ?? [];
    const size = pageSize ?? body.limit;
    return new Response(JSON.stringify({ content: all.slice(body.offset, body.offset + size), total: all.length }), {
      status: 200,
    });
  };
  return { fetchImpl, calls };
}

const doc = (id: string, locale = "en") => ({ sc_item_id: id, sc_locale: locale, title: `Title ${id}` });

describe("lookupDocuments", () => {
  it("splits keys into found and missing by id + locale", async () => {
    const { fetchImpl } = fakeSearch({ en: [doc("a"), doc("b")], fr: [doc("a", "fr")] });
    const result = await lookupDocuments({
      keys: [
        { id: "a", locale: "en" },
        { id: "c", locale: "en" },
        { id: "a", locale: "fr" },
        { id: "b", locale: "fr" },
      ],
      indexId: "idx",
      contextId: "ctx",
      fetchImpl,
    });

    expect(result.found.map((item) => `${item.id}/${item.locale}`)).toEqual(["a/en", "a/fr"]);
    expect(result.found[0].document.title).toBe("Title a");
    expect(result.missing).toEqual([
      { id: "c", locale: "en" },
      { id: "b", locale: "fr" },
    ]);
    expect(result.unchecked).toEqual([]);
  });

  it("pages through the index and stops once every id is found", async () => {
    const docs = Array.from({ length: 30 }, (_, index) => doc(`d-${index}`));
    const { fetchImpl, calls } = fakeSearch({ en: docs }, 10);
    const result = await lookupDocuments({ keys: [{ id: "d-15", locale: "en" }], indexId: "idx", contextId: "ctx", fetchImpl });

    expect(result.found.map((item) => item.id)).toEqual(["d-15"]);
    expect(calls.map((call) => call.offset)).toEqual([0, 10]);
  });

  it("reports ids as unchecked when the scan limit is reached", async () => {
    const docs = Array.from({ length: 30 }, (_, index) => doc(`d-${index}`));
    const { fetchImpl } = fakeSearch({ en: docs }, 10);
    const result = await lookupDocuments({
      keys: [{ id: "nope", locale: "en" }],
      indexId: "idx",
      contextId: "ctx",
      fetchImpl,
      maxScan: 20,
    });

    expect(result.unchecked).toEqual([{ id: "nope", locale: "en" }]);
    expect(result.missing).toEqual([]);
  });

  it("sends the context id header and index id", async () => {
    let seen: RequestInit | undefined;
    await lookupDocuments({
      keys: [{ id: "a", locale: "en" }],
      indexId: "idx-1",
      contextId: "ctx-1",
      fetchImpl: async (_url, init) => {
        seen = init;
        return new Response(JSON.stringify({ content: [], total: 0 }), { status: 200 });
      },
    });

    expect((seen?.headers as Record<string, string>)["x-sitecore-contextid"]).toBe("ctx-1");
    expect(JSON.parse(String(seen?.body)).config).toEqual({ id: "idx-1" });
  });

  it("throws when the Search API rejects the request", async () => {
    await expect(
      lookupDocuments({
        keys: [{ id: "a", locale: "en" }],
        indexId: "idx",
        contextId: "ctx",
        fetchImpl: async () => new Response(JSON.stringify({ detail: "bad context" }), { status: 401 }),
      }),
    ).rejects.toThrow(/HTTP 401: bad context/);
  });
});
