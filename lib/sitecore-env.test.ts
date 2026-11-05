import { describe, expect, it } from "vitest";
import { normalizeMarketplaceSearchConfigFields, resolveMarketplaceRuntimeOverrides } from "./sitecore-env";

describe("normalizeMarketplaceSearchConfigFields", () => {
  it("extracts field metadata from Sitecore search config payloads", () => {
    const fields = normalizeMarketplaceSearchConfigFields([
      {
        id: "article-index",
        name: "article-index",
        fields: [
          { name: "title", type: "string", description: "Article title" },
          { name: "publishDate", type: "date" },
          { name: "keywords", type: "keyword" },
        ],
      },
    ], "article-index");

    expect(fields.map((field) => field.name)).toEqual(["keywords", "publishDate", "title"]);
    expect(fields.find((field) => field.name === "title")?.type).toBe("string");
    expect(fields.find((field) => field.name === "publishDate")?.type).toBe("date");
  });
});

describe("resolveMarketplaceRuntimeOverrides", () => {
  it("reads the active search index and context id from the host provided application context", () => {
    const resolved = resolveMarketplaceRuntimeOverrides({
      data: {
        search: {
          indexId: "host-index-123",
        },
        sitecoreContextId: "sitecore-context-456",
      },
    });

    expect(resolved.indexId).toBe("host-index-123");
    expect(resolved.sitecoreContextId).toBe("sitecore-context-456");
  });
});
