"use client";

import { useMemo, useRef, useState } from "react";
import { buildDeleteOperations, parseDeleteKeys, readDeleteColumns, type ParsedDeleteKeys } from "@/lib/delete-operations";
import type { FoundDocument } from "@/lib/index-lookup";
import { DEFAULT_LOCALE, type DocumentKey } from "@/lib/ingestion";
import { failuresToCsv, type PushReport } from "@/lib/push-batching";
import { downloadCsv, sendOperationsInBatches } from "@/lib/push-client";
import { LocaleSelect } from "@/components/locale-select";
import { resolveLocaleChoice } from "@/lib/search-config";
import { OperationReportPanel, StatTile, type ReportLabels } from "@/components/operation-report";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";

const CONFIRM_PHRASE = "DELETE";
const DELETE_CONCURRENCY = 3;
const MAX_REVIEW_ROWS = 200;
// Radix Select doesn't allow "" as an item value, so "no column" choices use sentinels.
const AUTO_VALUE = "__auto__";
const NO_LOCALE_VALUE = "__none__";
const TITLE_FIELDS = ["title", "name", "heading", "description"];

const DELETE_REPORT_LABELS: ReportLabels = {
  title: "Deletion report",
  succeeded: "Accepted",
  allSucceeded: "SitecoreAI accepted every delete operation.",
};

type IndexOption = { name: string; sourceId: string };

type Status = { tone: "info" | "success" | "error"; text: string };

type LookupResponse = {
  found: FoundDocument[];
  missing: DocumentKey[];
  unchecked: DocumentKey[];
  scanned: Record<string, { scanned: number; total: number }>;
};

/** The reviewed list is only valid for the exact input, columns, locale, and index it was built from. */
type Review = ParsedDeleteKeys &
  LookupResponse & {
    text: string;
    defaultLocale: string;
    indexId: string;
    idField: string;
    localeField: string;
  };

type Verification = {
  checkedAt: string;
  stillPresent: FoundDocument[];
  removed: DocumentKey[];
  unchecked: DocumentKey[];
};

const keyOf = (key: DocumentKey) => `${key.id}\u0000${key.locale}`;

function documentTitle(document: Record<string, unknown>): string {
  for (const field of TITLE_FIELDS) {
    const value = document[field];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

async function lookupInIndex(indexId: string, keys: DocumentKey[], contextId?: string): Promise<LookupResponse> {
  const response = await fetch("/api/sitecore-lookup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ indexId, keys, contextId }),
  });
  const json = (await response.json().catch(() => ({}))) as Partial<LookupResponse> & { ok?: boolean; message?: string };
  if (!response.ok || !json.ok) {
    throw new Error(json.message ?? `Index lookup failed with HTTP ${response.status}.`);
  }
  return {
    found: json.found ?? [],
    missing: json.missing ?? [],
    unchecked: json.unchecked ?? [],
    scanned: json.scanned ?? {},
  };
}

export function DeletePanel({
  indexOptions,
  selectedIndexId,
  onIndexChange,
  ingestKeys,
  contextId,
  locales = [],
  localesLoading = false,
}: {
  indexOptions: IndexOption[];
  selectedIndexId: string;
  onIndexChange: (indexId: string) => void;
  /** Keys from the current ingest preview, offered as a shortcut to undo/clean up an import. */
  ingestKeys?: DocumentKey[];
  /** Sitecore context ID from the Marketplace host; local mode uses the server's SITECORE_EDGE_CONTEXT_ID. */
  contextId?: string;
  /** Locales configured on the selected push source (Search Configuration API). */
  locales?: string[];
  localesLoading?: boolean;
}) {
  const [text, setText] = useState("");
  const [defaultLocaleChoice, setDefaultLocaleChoice] = useState(DEFAULT_LOCALE);
  // Falls back to a supported locale when the selected push source doesn't have the chosen one.
  const defaultLocale = resolveLocaleChoice(defaultLocaleChoice, locales, DEFAULT_LOCALE);
  // "" = auto-detect; for locale, NO_LOCALE_VALUE = don't read a locale column.
  const [idFieldChoice, setIdFieldChoice] = useState("");
  const [localeFieldChoice, setLocaleFieldChoice] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  // Found documents the user has chosen to delete (by id + locale).
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmText, setConfirmText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [progress, setProgress] = useState(0);
  const [report, setReport] = useState<PushReport | null>(null);
  const [deletedDocs, setDeletedDocs] = useState<FoundDocument[]>([]);
  const [deletedIndexId, setDeletedIndexId] = useState("");
  const [verification, setVerification] = useState<Verification | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const columns = useMemo(() => readDeleteColumns(text), [text]);
  // A column chosen for previous input may not exist anymore; fall back to auto-detect.
  const idField = columns.includes(idFieldChoice) ? idFieldChoice : "";
  const localeField =
    localeFieldChoice === NO_LOCALE_VALUE || columns.includes(localeFieldChoice) ? localeFieldChoice : "";

  const indexName = indexOptions.find((option) => option.sourceId === selectedIndexId)?.name ?? selectedIndexId;
  const reviewIsCurrent =
    review !== null &&
    review.text === text &&
    review.defaultLocale === defaultLocale.trim() &&
    review.indexId === selectedIndexId &&
    review.idField === idField &&
    review.localeField === localeField;
  const selectedDocs = reviewIsCurrent ? review.found.filter((doc) => selected.has(keyOf(doc))) : [];
  const canDelete = selectedDocs.length > 0 && confirmText.trim() === CONFIRM_PHRASE && !deleting && !checking;
  const busy = deleting || checking;

  function updateText(next: string) {
    setText(next);
    setConfirmText("");
  }

  async function runReview() {
    setReviewError(null);
    setStatus(null);
    setConfirmText("");
    setReport(null);
    setVerification(null);

    let parsed: ParsedDeleteKeys;
    try {
      parsed = parseDeleteKeys(text, defaultLocale, {
        idField: idField || undefined,
        localeField: localeField === NO_LOCALE_VALUE ? null : localeField || undefined,
      });
    } catch (error) {
      setReview(null);
      setReviewError(error instanceof Error ? error.message : "Unable to read the delete list.");
      return;
    }

    if (parsed.keys.length === 0) {
      setReview(null);
      setReviewError(parsed.issues.length ? "No valid IDs were found." : "Enter at least one document ID to delete.");
      return;
    }

    setChecking(true);
    try {
      const lookup = await lookupInIndex(selectedIndexId, parsed.keys, contextId);
      setReview({
        ...parsed,
        ...lookup,
        text,
        defaultLocale: defaultLocale.trim(),
        indexId: selectedIndexId,
        idField,
        localeField,
      });
      setSelected(new Set(lookup.found.map(keyOf)));
      if (lookup.found.length === 0) {
        setReviewError(
          `None of the ${parsed.keys.length} ID(s) exist in ${indexName}. Nothing will be deleted. Check the ID column, the locale, and the selected push source.`,
        );
      }
    } catch (error) {
      setReview(null);
      setReviewError(
        `Couldn't check the index, so nothing can be deleted yet: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setChecking(false);
    }
  }

  function toggle(key: DocumentKey, checked: boolean) {
    setConfirmText("");
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(keyOf(key));
      else next.delete(keyOf(key));
      return next;
    });
  }

  function toggleAll(checked: boolean) {
    setConfirmText("");
    setSelected(checked && review ? new Set(review.found.map(keyOf)) : new Set());
  }

  function loadIngestKeys() {
    if (!ingestKeys?.length) return;
    const lines = ["id,locale", ...ingestKeys.map((key) => `${key.id},${key.locale}`)];
    updateText(lines.join("\n"));
    setReview(null);
    setStatus({ tone: "info", text: `Loaded ${ingestKeys.length} ID(s) from the ingest preview. Click Find records to continue.` });
  }

  function handleFileUpload(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      updateText(typeof reader.result === "string" ? reader.result : "");
      setReview(null);
      setStatus({ tone: "info", text: `Loaded ${file.name}. Click Find records to continue.` });
    };
    reader.onerror = () => setStatus({ tone: "error", text: `Unable to read ${file.name}.` });
    reader.readAsText(file);
  }

  async function verifyDeleted(docs: FoundDocument[], indexId: string) {
    if (docs.length === 0) return;
    setVerifying(true);
    try {
      const keys = docs.map(({ id, locale }) => ({ id, locale }));
      const lookup = await lookupInIndex(indexId, keys, contextId);
      setVerification({
        checkedAt: new Date().toISOString(),
        stillPresent: lookup.found,
        removed: lookup.missing,
        unchecked: lookup.unchecked,
      });
    } catch (error) {
      setStatus({
        tone: "error",
        text: `Delete was sent, but the index couldn't be checked afterwards: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setVerifying(false);
    }
  }

  async function runDelete() {
    if (!canDelete || !review) return;

    const docs = selectedDocs;
    const indexId = review.indexId;
    setDeleting(true);
    setStatus(null);
    setReport(null);
    setVerification(null);
    setProgress(0);

    try {
      const operations = buildDeleteOperations(docs.map(({ id, locale }) => ({ id, locale })));
      const result = await sendOperationsInBatches({
        endpoint: "/api/sitecore-delete",
        operations,
        indexId,
        concurrency: DELETE_CONCURRENCY,
        onProgress: setProgress,
      });

      setReport(result);
      setDeletedDocs(docs);
      setDeletedIndexId(indexId);
      // The records were deleted (or attempted); the old review no longer reflects the index.
      setReview(null);
      setSelected(new Set());
      setStatus(
        result.failed === 0
          ? { tone: "success", text: `SitecoreAI accepted ${result.succeeded} delete operation(s) for ${indexName}. Checking the index…` }
          : result.succeeded === 0
            ? { tone: "error", text: `Delete failed: all ${result.total} operation(s) were rejected. See the report below.` }
            : {
                tone: "error",
                text: `Delete partially succeeded: ${result.succeeded} accepted, ${result.failed} failed out of ${result.total}.`,
              },
      );

      await verifyDeleted(docs, indexId);
    } catch (error) {
      setStatus({ tone: "error", text: error instanceof Error ? error.message : "Unable to delete documents." });
    } finally {
      setDeleting(false);
      setConfirmText("");
    }
  }

  function downloadFailures() {
    if (!report?.failures.length) return;
    downloadCsv(failuresToCsv(report.failures), `delete-failures-${report.finishedAt.replace(/[:.]/g, "-")}.csv`);
  }

  return (
    <Card style="outline" padding="lg">
      <CardHeader>
        <CardTitle className="text-xl">Delete documents from a push source</CardTitle>
        <CardDescription className="max-w-3xl">
          Looks up each ID in the selected push source, shows the matching records, and deletes only the ones you
          confirm. Deletes go to the live index and can&apos;t be undone: to restore a document, push it again.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-6">
        <div className="grid gap-4 md:grid-cols-[2fr_1fr]">
          <div className="space-y-2">
            <Label htmlFor="delete-index-select">Push source</Label>
            <Select value={selectedIndexId} onValueChange={onIndexChange} disabled={indexOptions.length === 0 || busy}>
              <SelectTrigger id="delete-index-select" className="w-full">
                <SelectValue placeholder="No index options available" />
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
          <div className="space-y-2">
            <Label htmlFor="delete-default-locale">Default locale</Label>
            <LocaleSelect
              id="delete-default-locale"
              value={defaultLocale}
              locales={locales}
              loading={localesLoading}
              fallback={DEFAULT_LOCALE}
              onChange={(locale) => {
                setDefaultLocaleChoice(locale);
                setConfirmText("");
              }}
              disabled={busy}
            />
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Label htmlFor="delete-ids">Documents to delete</Label>
            <div className="flex items-center gap-2">
              {ingestKeys?.length ? (
                <Button type="button" variant="outline" size="sm" onClick={loadIngestKeys} disabled={busy}>
                  Use IDs from ingest preview ({ingestKeys.length})
                </Button>
              ) : null}
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.json,.txt,text/csv,application/json,text/plain"
                className="hidden"
                onChange={handleFileUpload}
              />
              <Button type="button" variant="outline" size="sm" onClick={() => fileInputRef.current?.click()} disabled={busy}>
                Upload CSV/JSON/TXT
              </Button>
            </div>
          </div>
          <Textarea
            id="delete-ids"
            value={text}
            onChange={(event) => updateText(event.target.value)}
            placeholder={"One ID per line, optionally with a locale:\nscai-launch\ncustomer-story,fr\n\nor CSV with an id (and locale) column, or JSON like [\"scai-launch\"] / [{\"id\":\"scai-launch\",\"locale\":\"en\"}]"}
            className="h-56 font-mono text-xs md:text-xs"
            spellCheck={false}
            disabled={busy}
          />
          <p className="text-sm text-subtle-text">
            Entries without a locale use the default locale. If the source has several locales, list each ID + locale
            pair you want removed; deleting one locale leaves the others in place.
          </p>
        </div>

        <Card style="filled" padding="md" className="gap-4">
          <div className="space-y-1">
            <CardTitle className="text-sm">Delete key</CardTitle>
            <CardDescription>
              SitecoreAI identifies a push document by the operation <span className="font-mono">id</span> it was pushed
              with. That id doesn&apos;t have to be a field in the index: it is the value of the <strong>ID column</strong>{" "}
              chosen on the Ingest tab. Pick the column in this input that holds the same values.
            </CardDescription>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="delete-id-column">ID column</Label>
              <Select
                value={idField || AUTO_VALUE}
                onValueChange={(value) => {
                  setIdFieldChoice(value === AUTO_VALUE ? "" : value);
                  setConfirmText("");
                }}
                disabled={busy}
              >
                <SelectTrigger id="delete-id-column" className="w-full font-mono">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={AUTO_VALUE}>Auto (column named &quot;id&quot;, or one ID per line)</SelectItem>
                  {columns.map((column) => (
                    <SelectItem key={column} value={column} className="font-mono">
                      {column}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="delete-locale-column">Locale column</Label>
              <Select
                value={localeField || AUTO_VALUE}
                onValueChange={(value) => {
                  setLocaleFieldChoice(value === AUTO_VALUE ? "" : value);
                  setConfirmText("");
                }}
                disabled={busy}
              >
                <SelectTrigger id="delete-locale-column" className="w-full font-mono">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={AUTO_VALUE}>Auto (column named &quot;locale&quot;)</SelectItem>
                  <SelectItem value={NO_LOCALE_VALUE}>None (use default locale)</SelectItem>
                  {columns
                    .filter((column) => column !== idField)
                    .map((column) => (
                      <SelectItem key={column} value={column} className="font-mono">
                        {column}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          {idField ? (
            <p className="text-sm text-subtle-text">
              The first line is read as a header row, and each row&apos;s{" "}
              <span className="font-mono text-primary-fg">{idField}</span> value is sent as the delete id.
            </p>
          ) : null}
        </Card>

        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={runReview} disabled={busy || !text.trim() || !selectedIndexId}>
            {checking ? "Checking index…" : "Find records"}
          </Button>
          {checking ? (
            <span className="flex items-center gap-2 text-sm text-subtle-text">
              <Spinner variant="primary" />
              Looking up the IDs in {indexName}…
            </span>
          ) : review && !reviewIsCurrent ? (
            <span className="text-sm text-subtle-text">The input changed since the last check. Find records again to continue.</span>
          ) : (
            <span className="text-sm text-subtle-text">
              Each ID is looked up in the index first. Only records that exist are shown and can be deleted.
            </span>
          )}
        </div>

        {reviewError ? (
          <Alert variant="danger">
            <AlertDescription>{reviewError}</AlertDescription>
          </Alert>
        ) : null}

        {review && reviewIsCurrent ? (
          <section className="space-y-4">
            <div className="grid gap-4 md:grid-cols-4">
              <StatTile label="Found in index" value={review.found.length} />
              <StatTile label="Not found" value={review.missing.length + review.unchecked.length} />
              <StatTile label="Invalid entries" value={review.issues.length} />
              <StatTile label="Duplicates removed" value={review.duplicates} />
            </div>

            {review.unchecked.length > 0 ? (
              <Alert variant="warning">
                <AlertDescription>
                  The index is larger than the lookup limit, so {review.unchecked.length} ID(s) couldn&apos;t be checked.
                  They are not included in the delete.
                </AlertDescription>
              </Alert>
            ) : null}

            {review.missing.length > 0 || review.unchecked.length > 0 ? (
              <KeyListAlert
                title={`Not found in ${indexName} (${review.missing.length + review.unchecked.length})`}
                description="No document with this exact ID and locale exists in the selected push source, so these won't be sent. Check the ID column, the locale, and the push source. Documents pushed in the last few minutes may not be searchable yet."
                keys={[...review.missing, ...review.unchecked]}
              />
            ) : null}

            {review.issues.length > 0 ? (
              <Alert variant="warning">
                <AlertTitle>Skipped entries</AlertTitle>
                <AlertDescription className="w-full justify-items-stretch">
                  <p>These entries have no usable ID and won&apos;t be checked or sent.</p>
                  <Table size="sm" containerClassName="mt-2 max-h-60 border border-border-color">
                    <TableHeader>
                      <TableRow>
                        <TableHead>Entry</TableHead>
                        <TableHead>Value</TableHead>
                        <TableHead>Issue</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {review.issues.slice(0, MAX_REVIEW_ROWS).map((issue) => (
                        <TableRow key={`${issue.entry}-${issue.value}`}>
                          <TableCell>{issue.entry}</TableCell>
                          <TableCell className="font-mono">{issue.value || "-"}</TableCell>
                          <TableCell>{issue.message}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </AlertDescription>
              </Alert>
            ) : null}

            {review.found.length > 0 ? (
              <>
                <div className="space-y-1">
                  <h3 className="text-md font-semibold">Records that will be deleted</h3>
                  <p className="text-sm text-subtle-text">
                    These documents exist in <span className="font-mono">{indexName}</span>. Clear a row to keep that
                    document.
                  </p>
                </div>
                <FoundDocumentsTable
                  docs={review.found}
                  selected={selected}
                  onToggle={toggle}
                  onToggleAll={toggleAll}
                  disabled={busy}
                />

                <Alert variant="danger">
                  <AlertTitle>Confirm deletion</AlertTitle>
                  <AlertDescription className="w-full justify-items-stretch space-y-3">
                    <p>
                      This permanently removes <strong>{selectedDocs.length}</strong> of the {review.found.length} record(s)
                      shown above from <span className="font-mono">{indexName}</span>
                      {indexName !== selectedIndexId ? <span className="font-mono"> ({selectedIndexId})</span> : null}. Type{" "}
                      <span className="font-mono font-semibold">{CONFIRM_PHRASE}</span> to continue.
                    </p>
                    <div className="flex flex-col gap-3 md:flex-row md:items-center">
                      <Input
                        aria-label={`Type ${CONFIRM_PHRASE} to confirm`}
                        value={confirmText}
                        onChange={(event) => setConfirmText(event.target.value)}
                        placeholder={CONFIRM_PHRASE}
                        className="font-mono md:w-48"
                        spellCheck={false}
                        autoComplete="off"
                        disabled={busy || selectedDocs.length === 0}
                      />
                      <Button colorScheme="danger" onClick={runDelete} disabled={!canDelete}>
                        {deleting ? "Deleting…" : `Delete ${selectedDocs.length} record(s)`}
                      </Button>
                      {deleting ? (
                        <span className="flex items-center gap-2 text-sm">
                          <Spinner variant="primary" />
                          {progress}/{selectedDocs.length} processed
                        </span>
                      ) : null}
                    </div>
                  </AlertDescription>
                </Alert>
              </>
            ) : null}
          </section>
        ) : null}

        {status ? (
          <Alert variant={status.tone === "success" ? "success" : status.tone === "error" ? "danger" : "default"}>
            <AlertDescription className="break-all">{status.text}</AlertDescription>
          </Alert>
        ) : null}

        {report ? <OperationReportPanel report={report} onDownload={downloadFailures} labels={DELETE_REPORT_LABELS} /> : null}

        {verifying ? (
          <span className="flex items-center gap-2 text-sm text-subtle-text">
            <Spinner variant="primary" />
            Checking that the records are gone…
          </span>
        ) : null}

        {verification && !verifying ? (
          <section className="space-y-3">
            <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
              <h3 className="text-md font-semibold">Verification</h3>
              <div className="flex items-center gap-3">
                <span className="text-sm text-subtle-text">checked {new Date(verification.checkedAt).toLocaleTimeString()}</span>
                <Button variant="outline" size="sm" onClick={() => verifyDeleted(deletedDocs, deletedIndexId)} disabled={busy}>
                  Check again
                </Button>
              </div>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <StatTile label="Removed from index" value={verification.removed.length} />
              <StatTile label="Still in index" value={verification.stillPresent.length + verification.unchecked.length} />
            </div>
            {verification.stillPresent.length === 0 && verification.unchecked.length === 0 ? (
              <Alert variant="success">
                <AlertDescription>All deleted records are gone from the index.</AlertDescription>
              </Alert>
            ) : (
              <KeyListAlert
                title="Still in the index"
                description="The index can take a few minutes to reflect deletes. Click Check again in a moment. If a record stays, its ID or locale differs from what was sent."
                keys={[...verification.stillPresent, ...verification.unchecked]}
                variant="warning"
              />
            )}
          </section>
        ) : null}
      </CardContent>
    </Card>
  );
}

function KeyListAlert({
  title,
  description,
  keys,
  variant = "warning",
}: {
  title: string;
  description: string;
  keys: DocumentKey[];
  variant?: "warning" | "danger";
}) {
  return (
    <Alert variant={variant}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="w-full justify-items-stretch">
        <p>{description}</p>
        <Table size="sm" containerClassName="mt-2 max-h-60 border border-border-color">
          <TableHeader>
            <TableRow>
              <TableHead>ID</TableHead>
              <TableHead>Locale</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {keys.slice(0, MAX_REVIEW_ROWS).map((key) => (
              <TableRow key={keyOf(key)}>
                <TableCell className="font-mono">{key.id}</TableCell>
                <TableCell className="font-mono">{key.locale || "-"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {keys.length > MAX_REVIEW_ROWS ? <p className="text-xs">…and {keys.length - MAX_REVIEW_ROWS} more.</p> : null}
      </AlertDescription>
    </Alert>
  );
}

function FoundDocumentsTable({
  docs,
  selected,
  onToggle,
  onToggleAll,
  disabled,
}: {
  docs: FoundDocument[];
  selected: Set<string>;
  onToggle: (key: DocumentKey, checked: boolean) => void;
  onToggleAll: (checked: boolean) => void;
  disabled: boolean;
}) {
  const allSelected = docs.length > 0 && docs.every((doc) => selected.has(keyOf(doc)));

  return (
    <>
      <Table size="sm" maxHeight={480} containerClassName="border border-border-color">
        <TableHeader>
          <TableRow>
            <TableHead className="w-10">
              <input
                type="checkbox"
                aria-label="Select all records"
                checked={allSelected}
                onChange={(event) => onToggleAll(event.target.checked)}
                disabled={disabled}
                className="size-4 accent-[var(--color-danger-500)]"
              />
            </TableHead>
            <TableHead>ID</TableHead>
            <TableHead>Locale</TableHead>
            <TableHead>Title</TableHead>
            <TableHead>URL</TableHead>
            <TableHead>Record</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {docs.slice(0, MAX_REVIEW_ROWS).map((doc) => {
            const url = typeof doc.document.url === "string" ? doc.document.url : "";
            return (
              <TableRow key={keyOf(doc)}>
                <TableCell>
                  <input
                    type="checkbox"
                    aria-label={`Delete ${doc.id} (${doc.locale})`}
                    checked={selected.has(keyOf(doc))}
                    onChange={(event) => onToggle(doc, event.target.checked)}
                    disabled={disabled}
                    className="size-4 accent-[var(--color-danger-500)]"
                  />
                </TableCell>
                <TableCell className="font-mono">{doc.id}</TableCell>
                <TableCell>
                  <Badge size="sm">{doc.locale || "-"}</Badge>
                </TableCell>
                <TableCell className="max-w-xs whitespace-normal">{documentTitle(doc.document) || "-"}</TableCell>
                <TableCell className="max-w-xs truncate font-mono text-xs" title={url}>
                  {url || "-"}
                </TableCell>
                <TableCell>
                  <details>
                    <summary className="cursor-pointer text-sm text-primary-fg">View fields</summary>
                    <pre className="mt-2 max-h-64 max-w-md overflow-auto whitespace-pre-wrap break-all font-mono text-xs">
                      {JSON.stringify(doc.document, null, 2)}
                    </pre>
                  </details>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {docs.length > MAX_REVIEW_ROWS ? (
        <p className="text-sm text-subtle-text">
          Showing the first {MAX_REVIEW_ROWS} of {docs.length} records. All selected records are deleted.
        </p>
      ) : null}
    </>
  );
}
