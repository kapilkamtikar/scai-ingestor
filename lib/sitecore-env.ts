import fs from "node:fs";
import path from "node:path";
import { experimental_createXMCClient } from "@sitecore-marketplace-sdk/xmc";
import { toKeyString } from "./ingestion";
import { findConfigLocales, normalizeMarketplaceSearchConfigFields, readConfigLocales } from "./search-config";
export { resolveMarketplaceRuntimeOverrides } from "./runtime-mode";
export { normalizeMarketplaceSearchConfigFields } from "./search-config";

const ENV_FILE_PATH = path.join(process.cwd(), ".env.local.ts");
const FALLBACK_SOURCE_CONFIG_PATHS = [
  path.resolve(process.cwd(), "../SearchSourceConfig.txt"),
  path.resolve(process.cwd(), "SearchSourceConfig.txt"),
  path.resolve(process.cwd(), "../scai-ingestor/SearchSourceConfig.txt"),
];
const INDEX_DROPDOWN_PATHS = [
  path.resolve(process.cwd(), "../IndexDropdown.txt"),
  path.resolve(process.cwd(), "IndexDropdown.txt"),
  path.resolve(process.cwd(), "../scai-ingestor/IndexDropdown.txt"),
];

function parseEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    return {};
  }

  const values: Record<string, string> = {};
  const content = fs.readFileSync(filePath, "utf8");

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (!line || line.startsWith("#")) {
      continue;
    }

    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) {
      continue;
    }

    let [, key, value] = match;
    value = value.trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    values[key] = value;
  }

  return values;
}

export function hydrateRuntimeEnvironment(): Record<string, string> {
  const fileValues = parseEnvFile(ENV_FILE_PATH);

  for (const [key, value] of Object.entries(fileValues)) {
    const existing = process.env[key];
    if (!existing || existing.trim() === "") {
      process.env[key] = value;
    }
  }

  return fileValues;
}

export function getRuntimeMode(): "marketplace" | "local" {
  const hasWindow = typeof window !== "undefined";
  const isEmbedded = hasWindow && window.parent !== window;
  return isEmbedded ? "marketplace" : "local";
}

export function isMarketplaceRuntime(): boolean {
  return getRuntimeMode() === "marketplace";
}

export function getSitecoreConfig(indexIdOverride?: string) {
  hydrateRuntimeEnvironment();

  const token = process.env.SCAI_TOKEN ?? process.env.SCAI_AUTH_TOKEN ?? "";
  const configToken = process.env.SCAI_CONFIG_TOKEN ?? "";
  const apiKey = process.env.SCAI_API_KEY ?? "";
  const clientId = process.env.SCAI_CLIENT_ID ?? process.env.CLIENT_ID ?? "";
  const clientSecret = process.env.SCAI_CLIENT_SECRET ?? process.env.CLIENT_SECRET ?? "";
  const resolvedIndexId = (indexIdOverride ?? process.env.SEARCH_INDEX_ID ?? "").trim();
  const sitecoreContextId = (process.env.SITECORE_EDGE_CONTEXT_ID ?? "").trim();

  if (resolvedIndexId) {
    process.env.SEARCH_INDEX_ID = resolvedIndexId;
  }

  return {
    baseUrl: process.env.SCAI_BASE_URL ?? "",
    configUrl: process.env.SCAI_CONFIG_URL ?? process.env.SCAI_BASE_URL ?? "",
    apiKey: apiKey.trim(),
    token: token.trim(),
    configToken: configToken.trim(),
    clientId: clientId.trim(),
    clientSecret: clientSecret.trim(),
    authToken: token.trim() || configToken.trim() || apiKey.trim(),
    indexId: resolvedIndexId || process.env.SEARCH_INDEX_ID || "",
    sitecoreContextId,
  };
}

export async function resolveMarketplaceSearchConfigMetadata(indexIdOverride?: string): Promise<{
  ok: boolean;
  endpoint?: string;
  indexId?: string;
  fields?: Array<{ name: string; type: string; rawType?: string; description?: string }>;
  locales?: string[];
  source?: string;
  authMode?: string;
  tokenSource?: string;
  message?: string;
  rawResponse?: unknown;
}> {
  hydrateRuntimeEnvironment();
  const config = getSitecoreConfig(indexIdOverride);
  const targetIndexId = (indexIdOverride ?? config.indexId ?? "").trim();

  if (!targetIndexId) {
    return {
      ok: false,
      message: "No Sitecore search index id is configured for the Marketplace search config lookup.",
    };
  }

  try {
    const accessToken = await getSitecoreConfigAccessToken();
    if (!accessToken) {
      return {
        ok: false,
        message: "No bearer token is available to query the Sitecore Search Configuration API.",
      };
    }

    const client = await experimental_createXMCClient({
      getAccessToken: async () => accessToken,
    });

    const requestOptions = config.sitecoreContextId
      ? { query: { sitecoreContextId: config.sitecoreContextId } }
      : undefined;
    const result = await client.search.getConfigs(requestOptions as never);
    const payload = (result as { data?: unknown })?.data ?? result;
    const configs = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { configs?: unknown[] })?.configs)
        ? (payload as { configs: unknown[] }).configs
        : [];

    const fields = normalizeMarketplaceSearchConfigFields(configs, targetIndexId);
    if (fields.length === 0) {
      return {
        ok: false,
        message: "The Search Configuration API returned valid config data but no fields for the selected index.",
        rawResponse: payload,
      };
    }

    return {
      ok: true,
      endpoint: "marketplace-sdk:/v1/config",
      indexId: targetIndexId,
      fields,
      locales: findConfigLocales(configs, targetIndexId),
      source: "marketplace-sdk",
      authMode: "bearer-token",
      tokenSource: "marketplace-sdk",
      message: "Loaded index field metadata from the Sitecore Search Configuration API via the Marketplace SDK.",
      rawResponse: payload,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "The Sitecore Search Configuration API request failed.",
      rawResponse: error,
    };
  }
}

export function buildIndexPushUrl(baseUrl: string, indexId: string): string {
  const trimmedBaseUrl = (baseUrl || "").trim().replace(/\/+$/, "");
  const resolvedIndexId = (indexId || "").trim();

  if (!trimmedBaseUrl || !resolvedIndexId) {
    return trimmedBaseUrl;
  }

  const normalized = trimmedBaseUrl.endsWith("/push") ? trimmedBaseUrl.slice(0, -"/push".length) : trimmedBaseUrl;

  if (/\/index\/[^/]+$/.test(normalized)) {
    return `${normalized.replace(/\/index\/[^/]+$/, `/index/${resolvedIndexId}`)}/push`;
  }

  return `${normalized.replace(/\/+$/, "")}/index/${resolvedIndexId}/push`;
}

export function readIndexDropdownOptions(): {
  ok: boolean;
  options?: Array<{ name: string; sourceId: string }>;
  defaultIndexId?: string;
  message?: string;
} {
  for (const candidatePath of INDEX_DROPDOWN_PATHS) {
    if (!fs.existsSync(candidatePath)) {
      continue;
    }

    try {
      const rawText = fs.readFileSync(candidatePath, "utf8");
      const parsed = JSON.parse(rawText);

      if (!Array.isArray(parsed)) {
        return { ok: false, message: "Index dropdown file is not a valid JSON array." };
      }

      const options = parsed
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
          name: typeof (item as Record<string, unknown>).name === "string" ? (item as Record<string, unknown>).name as string : "",
          sourceId: typeof (item as Record<string, unknown>).sourceId === "string" ? (item as Record<string, unknown>).sourceId as string : "",
        }))
        .filter((item) => item.name && item.sourceId);

      if (options.length === 0) {
        return { ok: false, message: "Index dropdown file does not contain valid name/sourceId entries." };
      }

      return {
        ok: true,
        defaultIndexId: options[0].sourceId,
        options,
      };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Unable to parse the index dropdown file.",
      };
    }
  }

  const envIndexId = (process.env.SEARCH_INDEX_ID ?? "").trim();
  if (envIndexId) {
    return {
      ok: true,
      defaultIndexId: envIndexId,
      options: [{ name: envIndexId, sourceId: envIndexId }],
    };
  }

  return {
    ok: false,
    message: "Index dropdown file was not found.",
  };
}

export type SitecorePushOperation = {
  action: "upsert" | "delete" | "update" | string;
  id: string;
  locale?: string;
  sc_url?: string;
  fields: Record<string, unknown>;
};

export function readFallbackSourceConfig(): {
  ok: boolean;
  sourcePath?: string;
  fields?: Array<{ name: string; type: string; rawType?: string; description?: string }>;
  locales?: string[];
  indexId?: string;
  message?: string;
} {
  for (const candidatePath of FALLBACK_SOURCE_CONFIG_PATHS) {
    if (!fs.existsSync(/* turbopackIgnore: true */ candidatePath)) {
      continue;
    }

    try {
      const rawText = fs.readFileSync(/* turbopackIgnore: true */ candidatePath, "utf8");
      const parsed = JSON.parse(rawText);

      if (!parsed || typeof parsed !== "object") {
        return { ok: false, sourcePath: candidatePath, message: "Fallback schema file is not a valid JSON object." };
      }

      const fields = Array.isArray(parsed.fields) ? parsed.fields : [];
      if (fields.length === 0) {
        return { ok: false, sourcePath: candidatePath, message: "Fallback schema file does not contain any fields." };
      }

      return {
        ok: true,
        sourcePath: candidatePath,
        indexId: typeof parsed.id === "string" ? parsed.id : undefined,
        locales: readConfigLocales(parsed),
        fields: fields.map((field: Record<string, unknown>, index: number) => {
          const type = typeof field?.type === "string" ? field.type : "string";
          const name = typeof field?.name === "string" ? field.name : `field_${index + 1}`;
          return {
            name,
            type,
            rawType: type,
            description: typeof field?.description === "string" ? field.description : typeof field?.displayName === "string" ? field.displayName : undefined,
          };
        }),
      };
    } catch (error) {
      return {
        ok: false,
        sourcePath: candidatePath,
        message: error instanceof Error ? error.message : "Unable to parse fallback schema file.",
      };
    }
  }

  return {
    ok: false,
    message: "Fallback Sitecore source config file was not found.",
  };
}

function normalizeApiCompatibleValue(value: unknown): unknown {
  if (value === undefined || value === null) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizeApiCompatibleValue(item)).join(",");
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (typeof value === "string") {
    return value.trim();
  }

  return value;
}

export function buildPushOperations(
  records: Array<Record<string, unknown>>,
  options: { locale?: string; defaultUrlPrefix?: string } = {},
): SitecorePushOperation[] {
  const locale = options.locale ?? "en";

  return records.map((record, index) => {
    const { action: _action, id: rawId, locale: _recordLocale, sc_url: rawScUrl, ...fields } = record;

    const idValue = toKeyString(rawId) || `record-${index + 1}`;

    const normalizedFields = Object.fromEntries(
      Object.entries(fields)
        .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== "")
        .map(([key, value]) => [key, normalizeApiCompatibleValue(value)]),
    );

    const scUrl =
      typeof rawScUrl === "string" && rawScUrl.trim()
        ? rawScUrl.trim()
        : typeof record.url === "string" && record.url.trim()
          ? record.url.trim()
          : typeof record.sc_url === "string" && record.sc_url.trim()
            ? record.sc_url.trim()
            : options.defaultUrlPrefix
              ? `${options.defaultUrlPrefix.replace(/\/+$/, "")}/${encodeURIComponent(idValue)}`
              : undefined;

    return {
      action: "upsert",
      id: String(idValue),
      locale: String((record.locale as string | undefined) ?? locale),
      ...(scUrl ? { sc_url: scUrl } : {}),
      fields: normalizedFields,
    };
  });
}

export async function getSitecoreConfigAccessToken(): Promise<string> {
  const config = getSitecoreConfig();
  const configToken = config.configToken.trim();
  if (configToken) {
    return configToken;
  }

  const directToken = config.token.trim();
  if (directToken) {
    return directToken;
  }

  const clientId = config.clientId;
  const clientSecret = config.clientSecret;
  if (!clientId || !clientSecret) {
    return "";
  }

  const response = await fetch("https://auth.sitecorecloud.io/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      audience: "https://api.sitecorecloud.io",
    }),
  });

  if (!response.ok) {
    throw new Error(`Token request failed: ${response.status}`);
  }

  const payload = (await response.json()) as { access_token?: string };
  return payload.access_token?.trim() ?? "";
}

export function buildSitecoreMetadataHeaders(tokenOverride?: string): Record<string, string> {
  const config = getSitecoreConfig();
  const token = tokenOverride !== undefined
    ? tokenOverride.trim()
    : (config.configToken.trim() || config.token.trim()).trim();
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  return headers;
}

export function buildSitecoreHeaders(): Record<string, string> {
  const config = getSitecoreConfig();
  const apiKey = config.apiKey.trim();
  const configToken = config.configToken.trim();
  const token = config.token.trim();
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };

  if (apiKey) {
    headers.Authorization = `ApiKey ${apiKey}`;
    return headers;
  }

  if (configToken) {
    headers.Authorization = `Bearer ${configToken}`;
    return headers;
  }

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  return headers;
}
