import { describe, expect, it } from "vitest";
import { findConfigLocales, isPushSearchConfig, readConfigLocales, resolveLocaleChoice, summarizeSearchConfigs } from "./search-config";

describe("isPushSearchConfig", () => {
  it("keeps only configs whose sourceType is push", () => {
    const configs = [
      { id: "a", name: "push-index", sourceType: "push" },
      { id: "b", name: "crawler-index", sourceType: "webCrawler" },
      { id: "c", name: "upper-push", sourceType: "PUSH" },
      { id: "d", name: "no-type" },
    ];

    expect(summarizeSearchConfigs(configs.filter(isPushSearchConfig)).map((config) => config.id)).toEqual(["a", "c"]);
  });
});

describe("readConfigLocales", () => {
  it("reads string and object locales, trimming and de-duplicating", () => {
    expect(readConfigLocales({ locales: ["en", " fr ", "en", "", { code: "fr-CA" }, 3] })).toEqual(["en", "fr", "fr-CA"]);
  });

  it("returns [] when the config has no locales", () => {
    expect(readConfigLocales({ id: "a" })).toEqual([]);
    expect(readConfigLocales(null)).toEqual([]);
  });

  it("finds the locales of the selected index", () => {
    const configs = [
      { id: "a", locales: ["en"] },
      { id: "b", name: "push-b", locales: ["de", "fr"] },
    ];
    expect(findConfigLocales(configs, "b")).toEqual(["de", "fr"]);
    expect(findConfigLocales(configs, "push-b")).toEqual(["de", "fr"]);
    expect(findConfigLocales(configs, "missing")).toEqual([]);
  });
});

describe("resolveLocaleChoice", () => {
  it("keeps a supported choice", () => {
    expect(resolveLocaleChoice("fr", ["en", "fr"], "en")).toBe("fr");
  });

  it("falls back to the preferred locale, then the first configured one", () => {
    expect(resolveLocaleChoice("de", ["fr", "en"], "en")).toBe("en");
    expect(resolveLocaleChoice("de", ["fr", "fr-CA"], "en")).toBe("fr");
  });

  it("keeps free text when the index lists no locales", () => {
    expect(resolveLocaleChoice(" de ", [], "en")).toBe("de");
    expect(resolveLocaleChoice("", [], "en")).toBe("en");
  });
});
