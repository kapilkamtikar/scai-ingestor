import { readConfigLocales } from "@/lib/search-config";
import { buildSitecoreHeaders, buildSitecoreMetadataHeaders, getSitecoreConfig, getSitecoreConfigAccessToken, hydrateRuntimeEnvironment, readFallbackSourceConfig, resolveMarketplaceSearchConfigMetadata } from "@/lib/sitecore-env";

export type SitecoreField = {
  name: string;
  type: string;
  rawType?: string;
  description?: string;
};

function normalizeType(value: unknown): string {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstDefined(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => typeof value === "string" && value.trim().length > 0);
}

function collectFieldEntries(node: unknown, output: SitecoreField[], seen: Set<string>) {
  if (!node) {
    return;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      collectFieldEntries(item, output, seen);
    }
    return;
  }

  if (!isPlainObject(node)) {
    return;
  }

  const entries = Object.entries(node);

  for (const [key, value] of entries) {
    const lowerKey = key.toLowerCase();
    const name = firstDefined(
      typeof value === "object" && value && "name" in value && typeof (value as Record<string, unknown>).name === "string" ? (value as Record<string, unknown>).name as string : undefined,
      typeof value === "object" && value && "field" in value && typeof (value as Record<string, unknown>).field === "string" ? (value as Record<string, unknown>).field as string : undefined,
      key,
    );

    const type = firstDefined(
      typeof value === "object" && value && "type" in value && typeof (value as Record<string, unknown>).type === "string" ? (value as Record<string, unknown>).type as string : undefined,
      typeof value === "object" && value && "fieldType" in value && typeof (value as Record<string, unknown>).fieldType === "string" ? (value as Record<string, unknown>).fieldType as string : undefined,
      typeof value === "object" && value && "datatype" in value && typeof (value as Record<string, unknown>).datatype === "string" ? (value as Record<string, unknown>).datatype as string : undefined,
      typeof value === "object" && value && "dataType" in value && typeof (value as Record<string, unknown>).dataType === "string" ? (value as Record<string, unknown>).dataType as string : undefined,
    );

    const isFieldLikeObject =
      lowerKey.includes("field") ||
      lowerKey.includes("schema") ||
      lowerKey.includes("attribute") ||
      lowerKey.includes("property") ||
      lowerKey.includes("metadata");

    if (isFieldLikeObject || type || lowerKey === "type") {
      if (typeof name === "string" && name.trim().length > 0) {
        const uniqueName = name.trim();
        if (!seen.has(uniqueName)) {
          seen.add(uniqueName);
          output.push({
            name: uniqueName,
            type: normalizeType(type ?? "unknown"),
            rawType: type,
            description: typeof node === "object" && node && "description" in node && typeof (node as Record<string, unknown>).description === "string" ? (node as Record<string, unknown>).description as string : undefined,
          });
        }
      }
    }

    collectFieldEntries(value, output, seen);
  }
}

function extractFields(payload: unknown): SitecoreField[] {
  const output: SitecoreField[] = [];
  const seen = new Set<string>();

  const candidates = [
    payload,
    isPlainObject(payload) ? payload.fields : undefined,
    isPlainObject(payload) ? payload.schema : undefined,
    isPlainObject(payload) ? payload.source : undefined,
    isPlainObject(payload) ? payload.index : undefined,
    isPlainObject(payload) ? payload.result : undefined,
    isPlainObject(payload) ? payload.data : undefined,
  ];

  for (const candidate of candidates) {
    collectFieldEntries(candidate, output, seen);
  }

  const sorted = [...output].sort((a, b) => a.name.localeCompare(b.name));
  const unique = sorted.filter((field) => field.name && field.name !== "type");

  return unique;
}

function buildCandidateUrls(baseUrl: string, indexId: string): string[] {
  const trimmed = (baseUrl || "").trim().replace(/\/+$/, "");

  if (!trimmed) {
    return [];
  }

  const withoutPush = trimmed.replace(/\/push$/, "");
  const base = withoutPush.endsWith(`/index/${indexId}`)
    ? withoutPush
    : `${withoutPush}${withoutPush.endsWith("/index") ? "" : "/index"}${withoutPush.includes(`/index/${indexId}`) ? "" : `/${indexId}`}`;

  return [...new Set([
    withoutPush,
    `${withoutPush}/source`,
    `${withoutPush}/sources`,
    `${withoutPush}/schema`,
    `${withoutPush}/fields`,
    `${withoutPush}/metadata`,
    `${base}`,
    `${base}/source`,
    `${base}/schema`,
    `${base}/fields`,
    `${base}/metadata`,
  ])];
}

export async function GET(request: Request) {
  hydrateRuntimeEnvironment();
  const url = new URL(request.url);
  const requestedIndexId = url.searchParams.get("indexId")?.trim() || undefined;
  const config = getSitecoreConfig(requestedIndexId);

  const marketplaceSdkResult = await resolveMarketplaceSearchConfigMetadata(requestedIndexId);
  if (marketplaceSdkResult.ok && Array.isArray(marketplaceSdkResult.fields) && marketplaceSdkResult.fields.length > 0) {
    return Response.json({
      ok: true,
      endpoint: marketplaceSdkResult.endpoint ?? "marketplace-sdk:/v1/config",
      indexId: marketplaceSdkResult.indexId ?? config.indexId,
      fields: marketplaceSdkResult.fields,
      locales: marketplaceSdkResult.locales ?? [],
      source: "push-index-marketplace-sdk",
      authMode: marketplaceSdkResult.authMode ?? "bearer-token",
      tokenSource: marketplaceSdkResult.tokenSource ?? "marketplace-sdk",
      message: marketplaceSdkResult.message ?? "Loaded Sitecore search metadata from the Marketplace SDK.",
      rawResponse: marketplaceSdkResult.rawResponse,
    });
  }

  const metadataBaseUrl = (config.configUrl || config.baseUrl || "").trim().replace(/\/+$/, "");
  const metadataToken = (config.configToken || config.token || "").trim();
  const hasCredentials = Boolean(config.apiKey || metadataToken || config.authToken || (config.clientId && config.clientSecret));

  if (!metadataBaseUrl || !hasCredentials || !config.indexId) {
    return Response.json(
      {
        ok: false,
        message: "Missing SitecoreAI config. Expected SCAI_CONFIG_URL/SCAI_BASE_URL, a valid SCAI_CONFIG_TOKEN/SCAI_TOKEN or SCAI_API_KEY, and SEARCH_INDEX_ID.",
        config: {
          baseUrl: !!config.baseUrl,
          configUrl: !!config.configUrl,
          apiKey: !!config.apiKey,
          token: !!config.token,
          configToken: !!config.configToken,
          indexId: !!config.indexId,
        },
      },
      { status: 400 },
    );
  }

  const candidateUrls = Array.from(
    new Set([
      metadataBaseUrl,
      ...buildCandidateUrls(metadataBaseUrl, config.indexId),
    ])
  );
  let effectiveMetadataToken = metadataToken;
  if (!effectiveMetadataToken && config.clientId && config.clientSecret) {
    effectiveMetadataToken = await getSitecoreConfigAccessToken();
  }
  const headers = effectiveMetadataToken
    ? buildSitecoreMetadataHeaders(effectiveMetadataToken)
    : buildSitecoreHeaders();

  let lastError = "";
  let lastStatus = 0;
  let lastRawResponse: unknown = null;
  const fallbackSchema = readFallbackSourceConfig();

  for (const endpoint of candidateUrls) {
    try {
      const response = await fetch(endpoint, { headers, method: "GET" });
      const content = await response.text();
      lastStatus = response.status;

      const parsedBody = content ? (() => {
        try {
          return JSON.parse(content);
        } catch {
          return content;
        }
      })() : null;
      lastRawResponse = parsedBody;

      if (!response.ok) {
        const detail = parsedBody ? (() => {
          if (typeof parsedBody === "string") {
            return parsedBody.slice(0, 300);
          }

          return parsedBody?.detail ?? parsedBody?.message ?? parsedBody?.error ?? response.statusText;
        })() : response.statusText;

        lastError = `${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`;

        if (response.status === 401 || response.status === 403) {
          if (fallbackSchema.ok && Array.isArray(fallbackSchema.fields) && fallbackSchema.fields.length > 0) {
            return Response.json({
              ok: true,
              endpoint: fallbackSchema.sourcePath ?? "local-fallback",
              indexId: fallbackSchema.indexId ?? config.indexId,
              fields: fallbackSchema.fields,
              locales: fallbackSchema.locales ?? [],
              source: "push-index-local-fallback",
              authMode: "fallback-local-file",
              tokenSource: "local-fallback",
              message: `Using the saved Sitecore source metadata from ${fallbackSchema.sourcePath ?? "SearchSourceConfig.txt"} because the live config endpoint rejected the current credentials.`,
            });
          }

          return Response.json(
            {
              ok: false,
              message: response.status === 403
                ? "SitecoreAI metadata access is forbidden for the current client credentials. The OAuth client likely lacks search-config permissions or the index is not owned by this tenant."
                : "SitecoreAI metadata access is unauthorized. The configured token or client credentials are invalid for this index.",
              indexId: config.indexId,
              endpoint,
              status: response.status,
              lastError,
              rawResponse: parsedBody,
              tokenSource: config.configToken ? "config-token" : config.token ? "token" : config.clientId && config.clientSecret ? "client-credentials" : "none",
            },
            { status: response.status },
          );
        }

        continue;
      }

      const fields = extractFields(parsedBody);

      if (fields.length > 0) {
        return Response.json({
          ok: true,
          endpoint,
          indexId: config.indexId,
          fields,
          locales: readConfigLocales(isPlainObject(parsedBody) ? parsedBody : undefined),
          source: "push-index",
          authMode: config.apiKey ? "api-key" : "bearer-token",
          tokenSource: config.configToken ? "config-token" : config.token ? "token" : config.clientId && config.clientSecret ? "client-credentials" : "none",
          payload: parsedBody,
        });
      }

      lastError = "No field metadata was found in the response.";
      lastStatus = response.status;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Unknown error";
    }
  }

  if (fallbackSchema.ok && Array.isArray(fallbackSchema.fields) && fallbackSchema.fields.length > 0) {
    return Response.json({
      ok: true,
      endpoint: fallbackSchema.sourcePath ?? "local-fallback",
      indexId: fallbackSchema.indexId ?? config.indexId,
      fields: fallbackSchema.fields,
      locales: fallbackSchema.locales ?? [],
      source: "push-index-local-fallback",
      authMode: "fallback-local-file",
      tokenSource: "local-fallback",
      message: `Using the saved Sitecore source metadata from ${fallbackSchema.sourcePath ?? "SearchSourceConfig.txt"}.`,
    });
  }

  return Response.json(
    {
      ok: false,
      message: "Unable to discover any SitecoreAI field metadata from the configured push index.",
      indexId: config.indexId,
      attemptedEndpoints: candidateUrls,
      lastError,
      lastStatus,
      authContract: "Use Authorization: ApiKey <key> for the configured SitecoreAI push key; Authorization: Bearer <token> is only used when no API key is configured.",
      tokenSource: config.configToken ? "config-token" : config.token ? "token" : config.clientId && config.clientSecret ? "client-credentials" : "none",
      rawResponse: lastRawResponse,
    },
    { status: 502 },
  );
}
