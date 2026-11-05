// Browser-safe helpers for Sitecore Search Configuration API responses (no Node.js imports).

export type SearchConfigField = { name: string; type: string; rawType?: string; description?: string };

function normalizeMarketplaceFieldType(value: unknown): string {
  if (typeof value !== "string") {
    return "unknown";
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return "unknown";
  }

  if (["string", "text", "keyword", "uuid", "date", "datetime"].includes(normalized)) {
    return normalized;
  }

  if (["int", "integer", "long", "number", "float", "double"].includes(normalized)) {
    return normalized;
  }

  if (["bool", "boolean"].includes(normalized)) {
    return "boolean";
  }

  if (["array", "list"].includes(normalized)) {
    return "array";
  }

  return normalized;
}

export function normalizeMarketplaceSearchConfigFields(
  configs: unknown,
  requestedIndexId?: string,
): SearchConfigField[] {
  if (!Array.isArray(configs)) {
    return [];
  }

  const targetIndex = (requestedIndexId ?? "").trim();
  const relevantConfigs = targetIndex
    ? configs.filter((config) => {
        if (!config || typeof config !== "object") {
          return false;
        }

        const items = config as Record<string, unknown>;
        const configId = typeof items.id === "string" ? items.id : "";
        const configName = typeof items.name === "string" ? items.name : "";
        const configKey = typeof items.searchClientKey === "string" ? items.searchClientKey : "";
        return configId === targetIndex || configName === targetIndex || configKey === targetIndex;
      })
    : configs;

  const visibleConfigs = relevantConfigs.length > 0 ? relevantConfigs : configs;
  const uniqueFields = new Map<string, SearchConfigField>();

  for (const config of visibleConfigs) {
    if (!config || typeof config !== "object") {
      continue;
    }

    const entries = Array.isArray((config as Record<string, unknown>).fields)
      ? ((config as Record<string, unknown>).fields as unknown[])
      : [];

    for (const field of entries) {
      if (!field || typeof field !== "object") {
        continue;
      }

      const item = field as Record<string, unknown>;
      const name =
        typeof item.name === "string"
          ? item.name
          : typeof item.displayName === "string"
            ? item.displayName
            : typeof item.id === "string"
              ? item.id
              : typeof item.key === "object" && item.key && typeof (item.key as Record<string, unknown>).name === "string"
                ? (item.key as Record<string, unknown>).name as string
                : "";
      if (!name) {
        continue;
      }

      const typeValue =
        typeof item.type === "string"
          ? item.type
          : typeof item.dataType === "string"
            ? item.dataType
            : typeof item.fieldType === "string"
              ? item.fieldType
              : "unknown";

      const normalized = {
        name,
        type: normalizeMarketplaceFieldType(typeValue),
        rawType: typeValue === "unknown" ? undefined : typeValue,
        description:
          typeof item.description === "string"
            ? item.description
            : typeof item.displayName === "string"
              ? item.displayName
              : undefined,
      };

      if (!uniqueFields.has(name)) {
        uniqueFields.set(name, normalized);
      }
    }
  }

  return [...uniqueFields.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export type SearchConfigSummary = {
  id: string;
  name: string;
  searchClientKey?: string;
  fieldCount: number;
};

/**
 * The Search Configuration API returns either a bare array or a { data } / { configs } wrapper,
 * depending on whether it came straight from fetch or through the Marketplace SDK query bridge.
 */
export function extractSearchConfigs(payload: unknown, depth = 0): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
  }

  if (!payload || typeof payload !== "object" || depth > 3) {
    return [];
  }

  const record = payload as Record<string, unknown>;
  for (const key of ["data", "configs", "items", "results"]) {
    if (key in record) {
      const nested = extractSearchConfigs(record[key], depth + 1);
      if (nested.length > 0) {
        return nested;
      }
    }
  }

  return [];
}

export function isPushSearchConfig(config: Record<string, unknown>): boolean {
  return typeof config.sourceType === "string" && config.sourceType.trim().toLowerCase() === "push";
}

export function summarizeSearchConfigs(configs: Array<Record<string, unknown>>): SearchConfigSummary[] {
  return configs
    .map((config) => {
      const id = typeof config.id === "string" ? config.id : "";
      const name = typeof config.name === "string" && config.name ? config.name : id;
      return {
        id,
        name,
        searchClientKey: typeof config.searchClientKey === "string" ? config.searchClientKey : undefined,
        fieldCount: Array.isArray(config.fields) ? config.fields.length : 0,
      };
    })
    .filter((config) => config.id);
}

/**
 * Reads the Sitecore (Edge) context id the Marketplace host granted this app via API access.
 * `resourceAccess` is current; `resources` is the deprecated equivalent on older hosts.
 */
export function resolveSitecoreContextIdFromApplicationContext(context: unknown): string | undefined {
  if (!context || typeof context !== "object") {
    return undefined;
  }

  const record = context as Record<string, unknown>;
  const resources = [record.resourceAccess, record.resources]
    .filter(Array.isArray)
    .flat() as Array<Record<string, unknown>>;

  for (const resource of resources) {
    const resourceContext = resource?.context as Record<string, unknown> | undefined;
    const candidate = resourceContext?.live ?? resourceContext?.preview;
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return undefined;
}

/**
 * Reads the locales a search source is configured for (e.g. `"locales": ["en", "fr", "fr-CA"]`).
 * Entries may be plain strings or objects such as `{ code: "en" }`. Order is kept; duplicates are dropped.
 */
export function readConfigLocales(config: unknown): string[] {
  if (!config || typeof config !== "object") {
    return [];
  }

  const raw = (config as Record<string, unknown>).locales;
  if (!Array.isArray(raw)) {
    return [];
  }

  const locales = raw
    .map((entry) => {
      if (typeof entry === "string") return entry.trim();
      if (entry && typeof entry === "object") {
        const item = entry as Record<string, unknown>;
        for (const key of ["code", "locale", "id", "name"]) {
          if (typeof item[key] === "string" && (item[key] as string).trim()) return (item[key] as string).trim();
        }
      }
      return "";
    })
    .filter(Boolean);

  return [...new Set(locales)];
}

/** Finds the config for an index (by id, name, or search client key) and returns its locales. */
export function findConfigLocales(configs: unknown, indexId: string): string[] {
  if (!Array.isArray(configs)) {
    return [];
  }
  const target = indexId.trim();
  const config = configs.find((item) => {
    if (!item || typeof item !== "object") return false;
    const record = item as Record<string, unknown>;
    return record.id === target || record.name === target || record.searchClientKey === target;
  });
  return readConfigLocales(config);
}

/**
 * Keeps the chosen locale if the index supports it; otherwise picks the preferred locale when the index has it,
 * else the index's first locale. With no known locales, the current value is kept as typed.
 */
export function resolveLocaleChoice(current: string, locales: string[], preferred: string): string {
  const value = current.trim();
  if (locales.length === 0) return value || preferred;
  if (locales.includes(value)) return value;
  return locales.includes(preferred) ? preferred : locales[0];
}
