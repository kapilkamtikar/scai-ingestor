export type RuntimeMode = "marketplace" | "local";

function getFirstStringValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  if (typeof value === "number") {
    return String(value);
  }

  return undefined;
}

export function resolveMarketplaceRuntimeOverrides(context: unknown): {
  indexId?: string;
  sitecoreContextId?: string;
} {
  if (!context || typeof context !== "object") {
    return {};
  }

  const visited = new Set<object>();
  const result: { indexId?: string; sitecoreContextId?: string } = {};

  const walk = (value: unknown): void => {
    if (!value || typeof value !== "object") {
      return;
    }

    if (visited.has(value as object)) {
      return;
    }

    visited.add(value as object);

    const entries = value as Record<string, unknown>;

    if (!result.indexId) {
      const indexKeys = [
        "searchIndexId",
        "searchIndex",
        "selectedIndexId",
        "selectedSourceId",
        "sourceId",
        "indexId",
        "searchClientKey",
      ];

      for (const key of indexKeys) {
        const candidate = getFirstStringValue(entries[key]);
        if (candidate) {
          result.indexId = candidate;
          break;
        }
      }
    }

    if (!result.sitecoreContextId) {
      const contextKeys = ["sitecoreContextId", "contextId", "searchContextId", "edgeContextId"];
      for (const key of contextKeys) {
        const candidate = getFirstStringValue(entries[key]);
        if (candidate) {
          result.sitecoreContextId = candidate;
          break;
        }
      }
    }

    for (const nested of Object.values(entries)) {
      walk(nested);
    }
  };

  walk(context);
  return result;
}

export function getRuntimeMode(): RuntimeMode {
  const hasWindow = typeof window !== "undefined";
  const isEmbedded = hasWindow && window.parent !== window;
  return isEmbedded ? "marketplace" : "local";
}

export function isMarketplaceRuntime(): boolean {
  return getRuntimeMode() === "marketplace";
}
