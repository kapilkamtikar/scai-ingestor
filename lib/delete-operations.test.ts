import { describe, expect, it } from "vitest";
import { buildDeleteOperations, parseDeleteKeys, readDeleteColumns, sanitizeDeleteOperations } from "./delete-operations";

describe("parseDeleteKeys", () => {
  it("reads one id per line with optional locale and default locale", () => {
    const result = parseDeleteKeys("sku-1\nsku-2,fr\n\n# comment\n  sku-3  ", "en");
    expect(result.format).toBe("list");
    expect(result.keys).toEqual([
      { id: "sku-1", locale: "en" },
      { id: "sku-2", locale: "fr" },
      { id: "sku-3", locale: "en" },
    ]);
    expect(result.issues).toEqual([]);
  });

  it("reads CSV with id and locale columns and ignores other columns", () => {
    const result = parseDeleteKeys("ID,title,Locale\na-1,Alpha,fr-CA\nb-2,Beta,\n", "en");
    expect(result.format).toBe("csv");
    expect(result.keys).toEqual([
      { id: "a-1", locale: "fr-CA" },
      { id: "b-2", locale: "en" },
    ]);
  });

  it("reads JSON strings, objects, and operations payloads", () => {
    expect(parseDeleteKeys('["a", 42]').keys).toEqual([
      { id: "a", locale: "en" },
      { id: "42", locale: "en" },
    ]);
    expect(parseDeleteKeys('{"operations":[{"action":"delete","id":"x","locale":"fr"}]}').keys).toEqual([
      { id: "x", locale: "fr" },
    ]);
  });

  it("removes duplicate id + locale pairs but keeps other locales", () => {
    const result = parseDeleteKeys("a\na,en\na,fr", "en");
    expect(result.keys).toEqual([
      { id: "a", locale: "en" },
      { id: "a", locale: "fr" },
    ]);
    expect(result.duplicates).toBe(1);
  });

  it("reports entries without a usable id", () => {
    const result = parseDeleteKeys('[{"id":""},{"title":"no id"},{"id":{"x":1}},"ok"]');
    expect(result.keys).toEqual([{ id: "ok", locale: "en" }]);
    expect(result.issues.map((issue) => issue.entry)).toEqual([1, 2, 3]);
  });

  it("uses a chosen ID column when the input has no id column", () => {
    const csv = "sku,title,lang\nsku-1,Alpha,fr\nsku-2,Beta,\n";
    expect(parseDeleteKeys(csv, "en", { idField: "sku" }).keys).toEqual([
      { id: "sku-1", locale: "fr" },
      { id: "sku-2", locale: "en" },
    ]);
    // Locale column "None": every entry uses the default locale.
    expect(parseDeleteKeys(csv, "en", { idField: "sku", localeField: null }).keys).toEqual([
      { id: "sku-1", locale: "en" },
      { id: "sku-2", locale: "en" },
    ]);
  });

  it("uses a chosen ID and locale property for JSON objects", () => {
    const json = '[{"url":"https://x/a","market":"fr"},{"url":"https://x/b"}]';
    expect(parseDeleteKeys(json, "en", { idField: "url", localeField: "market" }).keys).toEqual([
      { id: "https://x/a", locale: "fr" },
      { id: "https://x/b", locale: "en" },
    ]);
  });

  it("fails when the chosen column does not exist", () => {
    expect(() => parseDeleteKeys("a,b\n1,2", "en", { idField: "sku" })).toThrow(/"sku" was not found/);
  });

  it("lists columns for the pickers", () => {
    expect(readDeleteColumns("sku,title\nsku-1,Alpha")).toEqual(["sku", "title"]);
    expect(readDeleteColumns('[{"url":"a"},{"url":"b","lang":"en"}]')).toEqual(["url", "lang"]);
    expect(readDeleteColumns("")).toEqual([]);
  });

  it("throws on invalid JSON", () => {
    expect(() => parseDeleteKeys("[not json")).toThrow(/Invalid JSON/);
  });
});

describe("buildDeleteOperations", () => {
  it("never includes fields and omits empty locales", () => {
    expect(buildDeleteOperations([{ id: "a", locale: "en" }, { id: "b", locale: "" }])).toEqual([
      { action: "delete", id: "a", locale: "en" },
      { action: "delete", id: "b" },
    ]);
  });
});

describe("sanitizeDeleteOperations", () => {
  it("rebuilds valid operations and drops extra properties", () => {
    const { operations, errors } = sanitizeDeleteOperations([
      { action: "delete", id: "a", locale: "en", fields: { title: "x" }, sc_url: "https://x" },
    ]);
    expect(errors).toEqual([]);
    expect(operations).toEqual([{ action: "delete", id: "a", locale: "en" }]);
  });

  it("rejects upserts, missing ids, and non-arrays", () => {
    expect(sanitizeDeleteOperations([{ action: "upsert", id: "a", fields: {} }]).errors).toHaveLength(1);
    expect(sanitizeDeleteOperations([{ action: "delete" }]).errors).toHaveLength(1);
    expect(sanitizeDeleteOperations({}).errors).toHaveLength(1);
  });
});
