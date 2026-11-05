"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildCanonicalPushOperations,
  DEFAULT_LOCALE,
  parseCsvText,
  parseJsonText,
  type DocumentKey,
} from "@/lib/ingestion";
import { failuresToCsv, type PushReport } from "@/lib/push-batching";
import { downloadCsv, sendOperationsInBatches } from "@/lib/push-client";
import { getRuntimeMode } from "@/lib/runtime-mode";
import {
  extractSearchConfigs,
  isPushSearchConfig,
  normalizeMarketplaceSearchConfigFields,
  readConfigLocales,
  resolveLocaleChoice,
  resolveSitecoreContextIdFromApplicationContext,
  summarizeSearchConfigs,
} from "@/lib/search-config";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { DeletePanel } from "@/components/delete-panel";
import { LocaleSelect } from "@/components/locale-select";
import { OperationReportPanel, StatTile } from "@/components/operation-report";

type FieldInfo = {
  name: string;
  type: string;
  rawType?: string;
  description?: string;
};

type IndexResponse = {
  ok: boolean;
  message?: string;
  endpoint?: string;
  indexId?: string;
  fields?: FieldInfo[];
  /** Locales configured on the selected search source (Search Configuration API `locales`). */
  locales?: string[];
  attemptedEndpoints?: string[];
  lastError?: string;
  source?: string;
};

type MarketplaceSearchStatus = {
  state: "idle" | "loading" | "ready" | "error";
  step?: string;
  sitecoreContextId?: string;
  configCount?: number;
  error?: string;
};

const LOCAL_FALLBACK_SOURCE = "push-index-local-fallback";

type MappingField = {
  sourceField: string;
  targetField: string;
  type: string;
};

type IndexOption = {
  name: string;
  sourceId: string;
};

type MappingPreviewResponse = {
  ok: boolean;
  message?: string;
  sourceType?: "csv" | "json";
  recordCount?: number;
  sourceFields?: string[];
  mappedFields?: MappingField[];
  documents?: Array<Record<string, unknown>>;
  schemaFields?: FieldInfo[];
  pushPayload?: Record<string, unknown>;
  validationIssues?: Array<Record<string, unknown>>;
  idField?: string;
  localeField?: string;
  defaultLocale?: string;
  keys?: DocumentKey[];
};

type KeyOptions = {
  /** Source column holding the record id; "" = auto-detect a column named "id". */
  idField: string;
  /** Source column holding the locale; "" = use defaultLocale for every record. */
  localeField: string;
  defaultLocale: string;
};

type PushStatus = {
  tone: "info" | "success" | "error";
  text: string;
};

const MAX_KEY_ROWS = 20;
// Number of push batches sent to the API route at the same time.
const PUSH_CONCURRENCY = 3;

// Radix Select doesn't allow "" as an item value, so the "no column selected" options use sentinels.
const AUTO_ID_VALUE = "__auto__";
const NO_LOCALE_VALUE = "__none__";

const defaultCsv = `id,title,category,author\nscai-launch,Sitecore AI Launch,News,Jane Smith\ncustomer-story,Customer Story,Case Study,Alex Chen`;

function readSourceColumns(sourceText: string, sourceType: "csv" | "json"): string[] {
  try {
    const records = sourceType === "json" ? parseJsonText(sourceText) : parseCsvText(sourceText);
    const columns = new Set<string>();
    records.forEach((record) => Object.keys(record).forEach((key) => columns.add(key)));
    return Array.from(columns);
  } catch {
    return [];
  }
}

export default function Home() {
  const [data, setData] = useState<IndexResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [indexOptions, setIndexOptions] = useState<IndexOption[]>([]);
  const [selectedIndexId, setSelectedIndexId] = useState("");
  const [sourceType, setSourceType] = useState<"csv" | "json">("csv");
  const [sourceText, setSourceText] = useState(defaultCsv);
  const [fieldMapText, setFieldMapText] = useState('{"title":"title","category":"category","author":"author"}');
  const [keyOptions, setKeyOptions] = useState<KeyOptions>({ idField: "", localeField: "", defaultLocale: DEFAULT_LOCALE });
  const sourceColumns = useMemo(() => readSourceColumns(sourceText, sourceType), [sourceText, sourceType]);
  const indexLocales = useMemo(() => (data?.ok ? (data.locales ?? []) : []), [data]);
  // A column chosen for a previous file may not exist in the current data; treat it as auto/none.
  // Likewise, a default locale the newly selected index doesn't support falls back to one it does.
  const activeKeyOptions: KeyOptions = {
    ...keyOptions,
    idField: sourceColumns.includes(keyOptions.idField) ? keyOptions.idField : "",
    localeField: sourceColumns.includes(keyOptions.localeField) ? keyOptions.localeField : "",
    defaultLocale: resolveLocaleChoice(keyOptions.defaultLocale, indexLocales, DEFAULT_LOCALE),
  };
  const [preview, setPreview] = useState<MappingPreviewResponse | null>(null);
  // Locales in the preview (e.g. from a locale column) that the selected push source isn't configured for.
  const unsupportedPreviewLocales = useMemo(() => {
    if (indexLocales.length === 0 || !preview?.keys?.length) return [];
    return [...new Set(preview.keys.map((key) => key.locale))].filter((locale) => !indexLocales.includes(locale));
  }, [indexLocales, preview]);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [validationIssues, setValidationIssues] = useState<Array<Record<string, unknown>>>([]);
  const [pushStatus, setPushStatus] = useState<PushStatus | null>(null);
  const [generating, setGenerating] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [pushProgress, setPushProgress] = useState(0);
  const [pushReport, setPushReport] = useState<PushReport | null>(null);
  const [runtimeMode, setRuntimeMode] = useState<"marketplace" | "local" | null>(null);
  const [marketplaceContext, setMarketplaceContext] = useState<Record<string, unknown> | null>(null);
  const [marketplaceError, setMarketplaceError] = useState<string | null>(null);
  // Search configs loaded through the Marketplace SDK (host-authorized "Search Configuration REST API").
  const [marketplaceConfigs, setMarketplaceConfigs] = useState<Array<Record<string, unknown>> | null>(null);
  const [marketplaceSearch, setMarketplaceSearch] = useState<MarketplaceSearchStatus>({ state: "idle" });
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewRequestRef = useRef(0);

  useEffect(() => {
    const mode = getRuntimeMode();
    setRuntimeMode(mode);
  }, []);

  useEffect(() => {
    if (runtimeMode !== "marketplace") {
      setMarketplaceContext(null);
      setMarketplaceError(null);
      return;
    }

    let active = true;

    async function initializeMarketplaceClient() {
      let step = "Connecting to the SitecoreAI host";
      setMarketplaceSearch({ state: "loading", step });

      try {
        const [{ ClientSDK }, { XMC }] = await Promise.all([
          import("@sitecore-marketplace-sdk/client"),
          import("@sitecore-marketplace-sdk/xmc"),
        ]);
        // The XMC module is what exposes the xmc.* queries (incl. xmc.search.getConfigs) to this app.
        const client = await ClientSDK.init({ target: window.parent, modules: [XMC] });

        step = "Reading application.context";
        if (active) setMarketplaceSearch({ state: "loading", step });
        const result = await client.query("application.context");

        if (!active) {
          return;
        }

        const candidate = result as unknown as { data?: unknown; [key: string]: unknown };
        const contextValue =
          candidate && typeof candidate === "object"
            ? (("data" in candidate && candidate.data && typeof candidate.data === "object")
                ? (candidate.data as Record<string, unknown>)
                : (candidate as Record<string, unknown>))
            : null;

        setMarketplaceContext(contextValue);
        setMarketplaceError(null);

        const sitecoreContextId = resolveSitecoreContextIdFromApplicationContext(contextValue);
        if (!sitecoreContextId) {
          throw new Error(
            "application.context has no resourceAccess entry. Save the app's API access (SitecoreAI APIs) and reinstall/update the app in this environment.",
          );
        }

        step = "Calling xmc.search.getConfigs";
        setMarketplaceSearch({ state: "loading", step, sitecoreContextId });
        const configsResult = await client.query("xmc.search.getConfigs", {
          params: { query: { sitecoreContextId } },
        });

        if (!active) {
          return;
        }

        // The query result wraps the HTTP RequestResult ({ data, error, response }).
        const requestResult = configsResult.data as unknown as { error?: unknown; response?: { status?: number } } | undefined;
        if (configsResult.error || requestResult?.error) {
          const detail = configsResult.error?.message ?? JSON.stringify(requestResult?.error);
          const status = requestResult?.response?.status;
          throw new Error(`Search Configuration API failed${status ? ` (${status})` : ""}: ${detail}`);
        }

        const allConfigs = extractSearchConfigs(configsResult.data);
        // Only push sources can receive content from this app; hide every other source type.
        const configs = allConfigs.filter(isPushSearchConfig);
        const summaries = summarizeSearchConfigs(configs);
        if (summaries.length === 0) {
          throw new Error(
            allConfigs.length > 0
              ? `Search Configuration API returned ${allConfigs.length} config(s), but none with sourceType "push".`
              : "Search Configuration API returned no configs for this environment.",
          );
        }

        setMarketplaceConfigs(configs);
        setIndexOptions(summaries.map((config) => ({ name: config.name, sourceId: config.id })));
        setSelectedIndexId((current) =>
          summaries.some((config) => config.id === current) ? current : summaries[0].id,
        );
        setMarketplaceSearch({ state: "ready", sitecoreContextId, configCount: summaries.length });
      } catch (error) {
        if (!active) {
          return;
        }

        const message = error instanceof Error ? error.message : String(error);
        console.error(`[marketplace] ${step} failed`, error);
        setMarketplaceError(message);
        setMarketplaceSearch((current) => ({ ...current, state: "error", step, error: message }));
      }
    }

    initializeMarketplaceClient();

    return () => {
      active = false;
    };
  }, [runtimeMode]);

  useEffect(() => {
    // Marketplace mode binds the dropdown only to indexes returned by the Search Configuration API.
    if (runtimeMode !== "local") {
      return;
    }

    let active = true;

    async function loadIndexOptions() {
      try {
        const response = await fetch("/api/sitecore-index-options");
        const json = (await response.json()) as { ok?: boolean; options?: IndexOption[]; defaultIndexId?: string; message?: string };

        if (!active) {
          return;
        }

        if (!response.ok || !json.ok || !Array.isArray(json.options)) {
          setIndexOptions([]);
          return;
        }

        setIndexOptions(json.options);
        const defaultIndexId = json.defaultIndexId ?? json.options[0]?.sourceId ?? "";
        if (defaultIndexId) {
          setSelectedIndexId(defaultIndexId);
        }
      } catch (error) {
        console.error("Failed to load index options", error);
      }
    }

    loadIndexOptions();

    return () => {
      active = false;
    };
  }, [runtimeMode]);

  useEffect(() => {
    if (runtimeMode === null) {
      return;
    }

    // Ignore responses from a previous index/mode so a slow request can't overwrite newer data.
    let active = true;

    async function loadSchema() {
      if (runtimeMode === "marketplace") {
        if (marketplaceSearch.state === "error") {
          setData({ ok: false, message: marketplaceSearch.error ?? "Unable to load index metadata from SitecoreAI." });
          setLoading(false);
          return;
        }

        const marketplaceConfig = marketplaceConfigs?.find((config) => config.id === selectedIndexId);
        if (!marketplaceConfig) {
          // Still waiting for xmc.search.getConfigs.
          setLoading(true);
          return;
        }

        setData({
          ok: true,
          endpoint: "marketplace-sdk: xmc.search.getConfigs",
          indexId: selectedIndexId,
          fields: normalizeMarketplaceSearchConfigFields([marketplaceConfig], selectedIndexId),
          locales: readConfigLocales(marketplaceConfig),
          source: "marketplace-sdk",
        });
        setLoading(false);
        return;
      }

      if (!selectedIndexId) {
        return;
      }

      try {
        setLoading(true);
        const response = await fetch(`/api/sitecore-index?indexId=${encodeURIComponent(selectedIndexId)}`);
        const json = (await response.json()) as IndexResponse;
        if (active) {
          setData(json);
        }
      } catch (error) {
        if (active) {
          setData({
            ok: false,
            message: error instanceof Error ? error.message : "Failed to load SitecoreAI schema.",
          });
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    loadSchema();

    return () => {
      active = false;
    };
  }, [runtimeMode, selectedIndexId, marketplaceConfigs, marketplaceSearch.state, marketplaceSearch.error]);

  async function generatePreview(fieldMapOverride?: Record<string, string>, keyOptionsOverride?: KeyOptions) {
    const requestId = ++previewRequestRef.current;
    const keys = keyOptionsOverride ?? activeKeyOptions;
    setGenerating(true);
    setPreviewError(null);
    setValidationIssues([]);
    setPushStatus(null);

    try {
      let parsedFieldMap: Record<string, string> = {};

      if (fieldMapOverride) {
        parsedFieldMap = fieldMapOverride;
      } else if (fieldMapText.trim()) {
        try {
          parsedFieldMap = JSON.parse(fieldMapText) as Record<string, string>;
        } catch {
          throw new Error("Field map must be valid JSON like {\"title\":\"title\"}.");
        }
      }

      const response = await fetch("/api/sitecore-ingest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sourceText,
          sourceType,
          fieldMap: parsedFieldMap,
          indexId: selectedIndexId,
          // In Marketplace mode the server can't read search config with its own credentials, so send the schema.
          schemaFields: data?.source === "marketplace-sdk" ? data.fields : undefined,
          idField: keys.idField || undefined,
          localeField: keys.localeField || undefined,
          defaultLocale: keys.defaultLocale,
        }),
      });

      const json = (await response.json()) as MappingPreviewResponse;

      if (requestId !== previewRequestRef.current) {
        return;
      }

      if (!response.ok || !json.ok) {
        setValidationIssues(Array.isArray(json.validationIssues) ? json.validationIssues : []);
        throw new Error(json.message ?? "Unable to generate a mapping preview.");
      }

      setPreview(json);
    } catch (error) {
      if (requestId !== previewRequestRef.current) {
        return;
      }

      setPreviewError(error instanceof Error ? error.message : "Unknown preview error.");

      if (fieldMapOverride || keyOptionsOverride) {
        // Keep the mapping table editable, but drop the stale payload so it can't be pushed.
        setPreview((current) => (current ? { ...current, documents: undefined, pushPayload: undefined } : null));
      } else {
        setPreview(null);
      }
    } finally {
      if (requestId === previewRequestRef.current) {
        setGenerating(false);
      }
    }
  }

  function updateTargetField(sourceField: string, targetField: string) {
    if (!preview?.mappedFields) {
      return;
    }

    const schemaField = data?.fields?.find((field) => field.name === targetField);
    const nextMappedFields = preview.mappedFields.map((field) =>
      field.sourceField === sourceField
        ? { ...field, targetField, type: schemaField?.type ?? field.type }
        : field,
    );

    const nextFieldMap = Object.fromEntries(
      nextMappedFields.map((field) => [field.sourceField, field.targetField]),
    );

    setPreview({ ...preview, mappedFields: nextMappedFields });
    setFieldMapText(JSON.stringify(nextFieldMap, null, 2));
    generatePreview(nextFieldMap);
  }

  function updateKeyOptions(changes: Partial<KeyOptions>) {
    const next = { ...activeKeyOptions, ...changes };
    setKeyOptions(next);

    // Keep an existing preview in sync so the pushed ids/locales always match what is shown.
    if (preview) {
      generatePreview(undefined, next);
    }
  }

  function handleFileUpload(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }

    setUploading(true);
    setPushStatus(null);

    const isJson = file.name.toLowerCase().endsWith(".json");
    const nextType: "csv" | "json" = isJson ? "json" : "csv";

    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      setSourceType(nextType);
      setSourceText(text);
      setUploading(false);
      setPushStatus({ tone: "info", text: `Loaded ${file.name} (${text.length} chars) for ${nextType.toUpperCase()} mapping.` });
    };
    reader.onerror = () => {
      setUploading(false);
      setPushStatus({ tone: "error", text: `Unable to read ${file.name}. Please try another file.` });
    };
    reader.readAsText(file);

    event.target.value = "";
  }

  async function pushToSitecore() {
    if (!preview?.documents?.length) {
      setPushStatus({ tone: "error", text: "Generate a preview first before pushing documents." });
      return;
    }
    if (preview.defaultLocale && preview.defaultLocale !== activeKeyOptions.defaultLocale) {
      setPushStatus({
        tone: "error",
        text: `The default locale is now ${activeKeyOptions.defaultLocale} for this push source, but the preview was built with ${preview.defaultLocale}. Generate the preview again before pushing.`,
      });
      return;
    }

    setPushing(true);
    setPushStatus(null);
    setPushProgress(0);
    setPushReport(null);

    try {
      const operations = (
        Array.isArray(preview.pushPayload?.operations)
          ? preview.pushPayload.operations
          : buildCanonicalPushOperations(Array.isArray(preview.documents) ? preview.documents : [])
      ) as Array<Record<string, unknown>>;

      const report = await sendOperationsInBatches({
        endpoint: "/api/sitecore-push",
        operations,
        indexId: selectedIndexId,
        concurrency: PUSH_CONCURRENCY,
        onProgress: setPushProgress,
      });
      const { total, succeeded, failed, batches } = report;

      setPushReport(report);

      setPushStatus(
        failed === 0
          ? { tone: "success", text: `Push succeeded: ${succeeded} of ${total} record(s) ingested in ${batches} batch(es).` }
          : succeeded === 0
            ? { tone: "error", text: `Push failed: all ${total} record(s) were rejected. See the ingestion report below.` }
            : {
                tone: "error",
                text: `Push partially succeeded: ${succeeded} ingested, ${failed} failed out of ${total}. See the ingestion report below.`,
              },
      );
    } catch (error) {
      setPushStatus({
        tone: "error",
        text: error instanceof Error ? error.message : "Unable to push documents to SitecoreAI.",
      });
    } finally {
      setPushing(false);
    }
  }

  function downloadFailureReport() {
    if (!pushReport?.failures.length) {
      return;
    }

    downloadCsv(failuresToCsv(pushReport.failures), `ingestion-failures-${pushReport.finishedAt.replace(/[:.]/g, "-")}.csv`);
  }

  return (
    <main className="min-h-screen bg-subtle-bg px-4 py-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <Card style="outline" padding="lg">
          <CardHeader>
            <p className="text-xs font-semibold uppercase tracking-wider text-primary-fg">SitecoreAI Search Ingestion</p>
            <CardTitle className="text-3xl">Push source field discovery and mapping preview</CardTitle>
            <CardDescription className="max-w-3xl text-md">
              This app reads the configured SitecoreAI credentials and index metadata from the project-local values in
              the existing .env.local.ts file, then inspects the push source schema so you can map external CSV or JSON
              content accurately before pushing.
            </CardDescription>
            <CardAction>
              <Badge variant="bold" colorScheme="primary">
                {runtimeMode === "marketplace" ? "Marketplace mode" : runtimeMode === "local" ? "Local dev mode" : "Detecting mode…"}
              </Badge>
            </CardAction>
          </CardHeader>

          {runtimeMode === "marketplace" ? (
            <CardContent>
              {marketplaceError ? (
                <Alert variant="danger">
                  <AlertDescription>Marketplace context unavailable: {marketplaceError}</AlertDescription>
                </Alert>
              ) : marketplaceContext ? (
                <Alert variant="primary">
                  <AlertDescription>
                    Marketplace context loaded: {String((marketplaceContext as { name?: string }).name ?? "Sitecore host")}
                  </AlertDescription>
                </Alert>
              ) : (
                <Alert>
                  <AlertDescription>Initializing Marketplace host context…</AlertDescription>
                </Alert>
              )}
            </CardContent>
          ) : null}
        </Card>

        <Tabs defaultValue="ingest" className="gap-6">
          <TabsList>
            <TabsTrigger value="ingest">Ingest</TabsTrigger>
            <TabsTrigger value="delete">Delete</TabsTrigger>
          </TabsList>

          <TabsContent value="ingest" className="space-y-6">
            <section className="grid gap-6 lg:grid-cols-[1.2fr_0.8fr]">
              <Card style="outline" padding="lg" className="min-w-0">
                <CardHeader>
                  <CardTitle className="text-xl">Index schema</CardTitle>
                  <CardAction>
                    {loading ? (
                      <Badge colorScheme="primary">Loading…</Badge>
                    ) : data?.ok && data.source === LOCAL_FALLBACK_SOURCE ? (
                      <Badge colorScheme="warning">Local fallback</Badge>
                    ) : data?.ok ? (
                      <Badge colorScheme="success">Connected</Badge>
                    ) : (
                      <Badge colorScheme="danger">Error</Badge>
                    )}
                  </CardAction>
                </CardHeader>

                <CardContent className="space-y-4">
                  <div className="space-y-2">
                    <Label htmlFor="index-select">Active source index</Label>
                    <Select
                      value={selectedIndexId}
                      onValueChange={setSelectedIndexId}
                      disabled={indexOptions.length === 0}
                    >
                      <SelectTrigger id="index-select" className="w-full">
                        <SelectValue
                          placeholder={
                            runtimeMode === "marketplace" && marketplaceSearch.state === "loading"
                              ? "Loading indexes from SitecoreAI…"
                              : data?.indexId ?? "No index options available"
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {indexOptions.map((option, index) => (
                          <SelectItem key={`${option.sourceId}-${index}`} value={option.sourceId}>
                            {option.name} ({option.sourceId})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <dl className="divide-y divide-border-color rounded-md border border-border-color text-sm">
                    <DetailRow label="Index" value={selectedIndexId || data?.indexId || "n/a"} />
                    <DetailRow label="Endpoint" value={data?.endpoint ?? "n/a"} />
                    <DetailRow label="Schema source" value={data?.source ?? "n/a"} />
                  </dl>

                  {!loading && data?.ok && data.source === LOCAL_FALLBACK_SOURCE ? (
                    <Alert variant="warning">
                      <AlertDescription>
                        {data.message ?? "Using locally saved index metadata instead of live SitecoreAI data."}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  {runtimeMode === "marketplace" && marketplaceSearch.state !== "idle" ? (
                    <Alert variant={marketplaceSearch.state === "error" ? "danger" : "default"}>
                      <AlertTitle>Marketplace search config</AlertTitle>
                      <AlertDescription>
                        <p>
                          {marketplaceSearch.state === "ready"
                            ? `Loaded ${marketplaceSearch.configCount} config(s) via xmc.search.getConfigs.`
                            : marketplaceSearch.state === "loading"
                              ? `${marketplaceSearch.step}…`
                              : `${marketplaceSearch.step} failed: ${marketplaceSearch.error}`}
                        </p>
                        {marketplaceSearch.sitecoreContextId ? (
                          <p className="font-mono text-xs break-all">sitecoreContextId: {marketplaceSearch.sitecoreContextId}</p>
                        ) : null}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  {!loading && data && !data.ok ? (
                    <Alert variant="danger">
                      <AlertTitle>Schema lookup failed</AlertTitle>
                      <AlertDescription>
                        <p>{data.message ?? data.lastError ?? "Unknown error."}</p>
                        {data.attemptedEndpoints?.length ? (
                          <ul className="space-y-1 text-xs">
                            {data.attemptedEndpoints.map((uri) => (
                              <li key={uri} className="font-mono break-all">
                                {uri}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  {!loading && data?.ok && data.fields && data.fields.length > 0 ? (
                    <Table size="sm" maxHeight={420} containerClassName="border border-border-color">
                      <TableHeader>
                        <TableRow>
                          <TableHead>Field</TableHead>
                          <TableHead>Type</TableHead>
                          <TableHead>Description</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.fields.map((field) => (
                          <TableRow key={field.name}>
                            <TableCell className="font-mono text-primary-fg">{field.name}</TableCell>
                            <TableCell>
                              <Badge size="sm">{field.type}</Badge>
                            </TableCell>
                            <TableCell className="whitespace-normal text-subtle-text">{field.description ?? "-"}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  ) : null}
                </CardContent>
              </Card>

              <Card style="outline" padding="lg">
                <CardHeader>
                  <CardTitle className="text-xl">Mapping workflow</CardTitle>
                </CardHeader>
                <CardContent className="space-y-6">
                  <ol className="space-y-4 text-sm">
                    {[
                      "Load external CSV or JSON source",
                      "Discover target SitecoreAI fields from the connected push source",
                      "Map each source key to the index field name and type",
                      "Preview and validate the transformed document body",
                      "Push to the SitecoreAI ingestion endpoint",
                    ].map((step, index) => (
                      <li key={step} className="flex gap-3">
                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary-bg text-xs font-semibold text-primary-fg">
                          {index + 1}
                        </span>
                        <span>{step}</span>
                      </li>
                    ))}
                  </ol>

                  <Card style="filled" padding="md" className="gap-2">
                    <CardTitle className="text-sm">Next steps</CardTitle>
                    <CardDescription>
                      Use the field names from the table to build your transformation map. The app is structured so the same
                      field schema can be reused for CSV ingestion, JSON ingestion, or a future plugin adapter.
                    </CardDescription>
                  </Card>
                </CardContent>
              </Card>
            </section>

            <Card style="outline" padding="lg">
              <CardHeader>
                <CardTitle className="text-xl">CSV / JSON mapping preview</CardTitle>
                <CardDescription>
                  Paste a source file and map it to the target schema before generating a push-ready payload.
                </CardDescription>
                <CardAction className="flex items-center gap-3">
                  <Label htmlFor="source-type">Type</Label>
                  <Select value={sourceType} onValueChange={(value) => setSourceType(value as "csv" | "json")}>
                    <SelectTrigger id="source-type" size="sm" className="w-28">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="csv">CSV</SelectItem>
                      <SelectItem value="json">JSON</SelectItem>
                    </SelectContent>
                  </Select>
                </CardAction>
              </CardHeader>

              <CardContent className="space-y-6">
                <div className="grid gap-6 xl:grid-cols-2">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="source-data">Source data</Label>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".csv,.json,text/csv,application/json"
                        className="hidden"
                        onChange={handleFileUpload}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={uploading}
                      >
                        {uploading ? "Uploading…" : "Upload CSV/JSON"}
                      </Button>
                    </div>
                    <Textarea
                      id="source-data"
                      value={sourceText}
                      onChange={(event) => setSourceText(event.target.value)}
                      className="h-72 font-mono text-xs md:text-xs"
                      spellCheck={false}
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="flex h-8 items-center">
                      <Label htmlFor="field-map">Field map JSON</Label>
                    </div>
                    <Textarea
                      id="field-map"
                      value={fieldMapText}
                      onChange={(event) => setFieldMapText(event.target.value)}
                      className="h-72 font-mono text-xs md:text-xs"
                      spellCheck={false}
                    />
                  </div>
                </div>

                <Card style="filled" padding="md" className="gap-4">
                  <div className="space-y-1">
                    <CardTitle className="text-sm">Upsert key</CardTitle>
                    <CardDescription>
                      SitecoreAI adds a record when its ID is new and replaces the existing document when the ID (and
                      locale) already exists. Pick a column whose values are unique and stable across imports.
                    </CardDescription>
                  </div>
                  <div className="grid gap-4 md:grid-cols-3">
                    <div className="space-y-2">
                      <Label htmlFor="id-column">ID column</Label>
                      <Select
                        value={activeKeyOptions.idField || AUTO_ID_VALUE}
                        onValueChange={(value) => updateKeyOptions({ idField: value === AUTO_ID_VALUE ? "" : value })}
                      >
                        <SelectTrigger id="id-column" className="w-full font-mono">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={AUTO_ID_VALUE}>Auto-detect (column named &quot;id&quot;)</SelectItem>
                          {sourceColumns.map((column) => (
                            <SelectItem key={column} value={column} className="font-mono">
                              {column}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="locale-column">Locale column</Label>
                      <Select
                        value={activeKeyOptions.localeField || NO_LOCALE_VALUE}
                        onValueChange={(value) => updateKeyOptions({ localeField: value === NO_LOCALE_VALUE ? "" : value })}
                      >
                        <SelectTrigger id="locale-column" className="w-full font-mono">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_LOCALE_VALUE}>None (use default locale)</SelectItem>
                          {sourceColumns
                            .filter((column) => column !== activeKeyOptions.idField)
                            .map((column) => (
                              <SelectItem key={column} value={column} className="font-mono">
                                {column}
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="default-locale">Default locale</Label>
                      <LocaleSelect
                        id="default-locale"
                        value={activeKeyOptions.defaultLocale}
                        locales={indexLocales}
                        loading={loading}
                        fallback={DEFAULT_LOCALE}
                        onChange={(locale) => updateKeyOptions({ defaultLocale: locale })}
                      />
                    </div>
                  </div>
                </Card>

                <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                  <div className="flex items-center gap-3">
                    <Button onClick={() => generatePreview()} disabled={generating}>
                      {generating ? "Generating…" : "Generate preview"}
                    </Button>
                    <Button
                      variant="outline"
                      colorScheme="primary"
                      onClick={pushToSitecore}
                      disabled={pushing || !preview?.documents?.length}
                    >
                      {pushing ? "Pushing…" : "Push to SitecoreAI"}
                    </Button>
                  </div>
                  <div className="flex items-center gap-2 text-sm text-subtle-text">
                    {pushing ? (
                      <>
                        <Spinner variant="primary" />
                        <span>
                          {pushProgress}/{preview?.documents?.length ?? 0} records pushed
                        </span>
                      </>
                    ) : (
                      <span>
                        {pushReport
                          ? `${pushReport.succeeded}/${pushReport.total} records ingested`
                          : preview
                            ? `${preview.recordCount ?? 0} records mapped`
                            : "No preview yet"}
                      </span>
                    )}
                  </div>
                </div>

                {previewError ? (
                  <Alert variant="danger">
                    <AlertTitle>Preview validation failed</AlertTitle>
                    <AlertDescription className="w-full justify-items-stretch">
                      <p>{previewError}</p>
                      {validationIssues.length > 0 ? (
                        <Table size="sm" containerClassName="mt-2 border border-border-color">
                          <TableHeader>
                            <TableRow>
                              <TableHead>Record</TableHead>
                              <TableHead>Source</TableHead>
                              <TableHead>Target</TableHead>
                              <TableHead>Type</TableHead>
                              <TableHead>Issue</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {validationIssues.map((issue, idx) => (
                              <TableRow key={`${String(issue.sourceField ?? "field")}-${String(issue.targetField ?? "target")}-${idx}`}>
                                <TableCell>{Number(issue.recordIndex ?? 0) + 1}</TableCell>
                                <TableCell className="font-mono">{String(issue.sourceField ?? "-")}</TableCell>
                                <TableCell className="font-mono">{String(issue.targetField ?? "-")}</TableCell>
                                <TableCell>{String(issue.type ?? "-")}</TableCell>
                                <TableCell className="whitespace-normal">{String(issue.message ?? "Invalid value")}</TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      ) : null}
                    </AlertDescription>
                  </Alert>
                ) : null}

                {pushStatus ? (
                  <Alert variant={pushing ? "primary" : pushStatus.tone === "success" ? "success" : pushStatus.tone === "error" ? "danger" : "default"}>
                    <AlertDescription className="break-all">{pushStatus.text}</AlertDescription>
                  </Alert>
                ) : null}

                {pushReport ? <OperationReportPanel report={pushReport} onDownload={downloadFailureReport} /> : null}

                {preview && preview.ok ? (
                  <div className="space-y-6">
                    <div className="grid gap-4 md:grid-cols-3">
                      <StatTile label="Source fields" value={preview.sourceFields?.length ?? 0} />
                      <StatTile label="Mapped fields" value={preview.mappedFields?.length ?? 0} />
                      <StatTile label="Documents" value={preview.recordCount ?? 0} />
                    </div>

                    <section className="space-y-3">
                      <h3 className="text-md font-semibold">Mapping result</h3>
                      <Table size="sm" containerClassName="border border-border-color">
                        <TableHeader>
                          <TableRow>
                            <TableHead>Source</TableHead>
                            <TableHead>Target</TableHead>
                            <TableHead>Type</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {(preview.mappedFields ?? []).map((field) => {
                            const indexFields = data?.fields ?? [];
                            const inIndex = indexFields.some((indexField) => indexField.name === field.targetField);

                            return (
                              <TableRow key={field.sourceField}>
                                <TableCell className="font-mono">
                                  <div className="flex items-center gap-2">
                                    <span>{field.sourceField}</span>
                                    {field.sourceField === preview.idField ? (
                                      <Badge size="sm" variant="bold" colorScheme="primary">
                                        ID
                                      </Badge>
                                    ) : null}
                                    {field.sourceField === preview.localeField ? (
                                      <Badge
                                        size="sm"
                                        variant="bold"
                                        title="Used as each record's locale; not pushed as an index field."
                                      >
                                        Locale
                                      </Badge>
                                    ) : null}
                                  </div>
                                </TableCell>
                                <TableCell className="w-1/2">
                                  <Select
                                    value={field.targetField}
                                    onValueChange={(value) => updateTargetField(field.sourceField, value)}
                                  >
                                    <SelectTrigger size="sm" className="w-full font-mono">
                                      <SelectValue placeholder="Select a target field" />
                                    </SelectTrigger>
                                    <SelectContent>
                                      {!inIndex && field.targetField ? (
                                        <SelectItem value={field.targetField} className="font-mono">
                                          {field.targetField} (not in index)
                                        </SelectItem>
                                      ) : null}
                                      {indexFields.map((indexField) => (
                                        <SelectItem key={indexField.name} value={indexField.name} className="font-mono">
                                          {indexField.name}
                                        </SelectItem>
                                      ))}
                                    </SelectContent>
                                  </Select>
                                </TableCell>
                                <TableCell>
                                  <Badge size="sm">{field.type}</Badge>
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </section>

                    {preview.keys?.length ? (
                      <section className="space-y-3">
                        <div className="space-y-1">
                          <h3 className="text-md font-semibold">Upsert keys</h3>
                          <p className="text-sm text-subtle-text">
                            ID from column <span className="font-mono text-primary-fg">{preview.idField}</span>
                            {preview.localeField ? (
                              <>
                                , locale from column <span className="font-mono text-primary-fg">{preview.localeField}</span>{" "}
                                (default <span className="font-mono">{preview.defaultLocale}</span>)
                              </>
                            ) : (
                              <>
                                , locale <span className="font-mono">{preview.defaultLocale}</span> for all records
                              </>
                            )}
                            . Existing documents with the same ID and locale will be replaced.
                          </p>
                        </div>
                        {unsupportedPreviewLocales.length > 0 ? (
                          <Alert variant="warning">
                            <AlertDescription>
                              <span>
                                Some records use locale(s){" "}
                                <span className="font-mono">{unsupportedPreviewLocales.join(", ")}</span>, which this push
                                source isn&apos;t configured for (it supports{" "}
                                <span className="font-mono">{indexLocales.join(", ")}</span>). SitecoreAI may reject those
                                records.
                              </span>
                            </AlertDescription>
                          </Alert>
                        ) : null}
                        <Table size="sm" containerClassName="border border-border-color">
                          <TableHeader>
                            <TableRow>
                              <TableHead>Record</TableHead>
                              <TableHead>ID</TableHead>
                              <TableHead>Locale</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {preview.keys.slice(0, MAX_KEY_ROWS).map((key, index) => (
                              <TableRow key={`${key.id}-${key.locale}`}>
                                <TableCell className="text-subtle-text">{index + 1}</TableCell>
                                <TableCell className="font-mono">{key.id}</TableCell>
                                <TableCell className="font-mono">{key.locale}</TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                        {preview.keys.length > MAX_KEY_ROWS ? (
                          <p className="text-sm text-subtle-text">…and {preview.keys.length - MAX_KEY_ROWS} more.</p>
                        ) : null}
                      </section>
                    ) : null}

                    <div className="grid gap-6 xl:grid-cols-2">
                      <JsonPanel title="Preview document" value={preview.documents?.[0] ?? {}} />
                      <JsonPanel title="Push payload" value={preview.pushPayload ?? {}} />
                    </div>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="delete">
            <DeletePanel
              indexOptions={indexOptions}
              selectedIndexId={selectedIndexId}
              onIndexChange={setSelectedIndexId}
              ingestKeys={preview?.ok ? preview.keys : undefined}
              locales={indexLocales}
              localesLoading={loading}
              contextId={runtimeMode === "marketplace" ? marketplaceSearch.sitecoreContextId : undefined}
            />
          </TabsContent>
        </Tabs>
      </div>
    </main>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 px-3 py-2">
      <dt className="text-subtle-text">{label}</dt>
      <dd className="max-w-xs truncate font-mono text-xs leading-5" title={value}>
        {value}
      </dd>
    </div>
  );
}

function JsonPanel({ title, value }: { title: string; value: unknown }) {
  return (
    <Card style="filled" padding="md" className="min-w-0 gap-3">
      <CardTitle className="text-sm">{title}</CardTitle>
      <pre className="max-h-[480px] overflow-auto whitespace-pre-wrap break-all font-mono text-xs">
        {JSON.stringify(value, null, 2)}
      </pre>
    </Card>
  );
}
