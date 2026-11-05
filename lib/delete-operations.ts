// Helpers for removing documents from a push source through the SitecoreAI Ingestion Service API.
// Deletes use the same endpoint as upserts (POST {base}/v1/index/{config_id}/push) with operations shaped like
//   { "action": "delete", "id": "sku-10432", "locale": "en" }
// `fields` must not be sent on delete operations. `locale` is required when the source has locales configured.
// This file is browser-safe (imported by the page): keep Node.js imports out of it.

import { DEFAULT_LOCALE, normalizeKey, parseCsvText, toKeyString, type DocumentKey } from "./ingestion";

export type DeleteOperation = { action: "delete"; id: string; locale?: string };

export type DeleteKeyIssue = {
  /** 1-based entry number (line for lists, row for CSV, array position for JSON). */
  entry: number;
  value: string;
  message: string;
};

export type ParsedDeleteKeys = {
  format: "json" | "csv" | "list";
  keys: DocumentKey[];
  issues: DeleteKeyIssue[];
  /** Number of entries dropped because the same id + locale was already listed. */
  duplicates: number;
};

const ID_KEYS = ["id"];
const LOCALE_KEYS = ["locale", "language", "lang"];

function findKey(record: Record<string, unknown>, candidates: string[]): string | undefined {
  return Object.keys(record).find((key) => candidates.includes(normalizeKey(key)));
}

function describe(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function splitDelimited(line: string): string[] {
  const delimiter = line.includes("\t") ? "\t" : line.includes(",") ? "," : line.includes(";") ? ";" : null;
  return (delimiter ? line.split(delimiter) : [line]).map((cell) => cell.trim().replace(/^"(.*)"$/, "$1"));
}

type RawEntry = { entry: number; id: unknown; locale: unknown };

export type DeleteKeyOptions = {
  /** Column/property holding the document id. Empty = auto-detect a column named "id". */
  idField?: string;
  /** Column/property holding the locale. Empty = auto-detect locale/language/lang; null = no locale column. */
  localeField?: string | null;
};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function jsonItems(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    const list = ["operations", "ids", "items", "documents", "records"].map((key) => record[key]).find(Array.isArray);
    return (list as unknown[] | undefined) ?? [record];
  }
  throw new Error("JSON must be an array of IDs, an array of objects with an id, or an object with an operations array.");
}

function isJsonText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("[") || trimmed.startsWith("{");
}

/**
 * Column names available for the ID/locale pickers: object keys for JSON input,
 * otherwise the cells of the first line (treated as a CSV header).
 */
export function readDeleteColumns(text: string): string[] {
  if (!text.trim()) return [];

  try {
    if (isJsonText(text)) {
      const columns = new Set<string>();
      for (const item of jsonItems(JSON.parse(text.trim()))) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          Object.keys(item).forEach((key) => columns.add(key));
        }
      }
      return Array.from(columns);
    }

    const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
    return Array.from(new Set(splitDelimited(firstLine).filter(Boolean)));
  } catch {
    return [];
  }
}

function pickKey(record: Record<string, unknown>, explicit: string | null | undefined, candidates: string[]): string | undefined {
  if (explicit === null) return undefined;
  if (explicit) return explicit in record ? explicit : undefined;
  return findKey(record, candidates);
}

function assertColumnExists(records: Array<Record<string, unknown>>, column: string | null | undefined, label: string) {
  if (column && records.length > 0 && !records.some((record) => column in record)) {
    throw new Error(`${label} column "${column}" was not found in the input.`);
  }
}

function recordEntries(records: Array<Record<string, unknown>>, options: DeleteKeyOptions): RawEntry[] {
  assertColumnExists(records, options.idField, "ID");
  assertColumnExists(records, options.localeField, "Locale");
  return records.map((record, position) => {
    const idKey = pickKey(record, options.idField, ID_KEYS);
    const localeKey = pickKey(record, options.localeField, LOCALE_KEYS);
    return { entry: position + 1, id: idKey ? record[idKey] : undefined, locale: localeKey ? record[localeKey] : undefined };
  });
}

function readJsonEntries(text: string, options: DeleteKeyOptions): RawEntry[] {
  const items = jsonItems(parseJson(text));
  const objects = items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item));
  assertColumnExists(objects, options.idField, "ID");
  assertColumnExists(objects, options.localeField, "Locale");

  return items.map((item, position) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      const idKey = pickKey(record, options.idField, ID_KEYS);
      const localeKey = pickKey(record, options.localeField, LOCALE_KEYS);
      return { entry: position + 1, id: idKey ? record[idKey] : undefined, locale: localeKey ? record[localeKey] : undefined };
    }
    return { entry: position + 1, id: item, locale: undefined };
  });
}

function readTextEntries(text: string, options: DeleteKeyOptions): { format: "csv" | "list"; entries: RawEntry[] } {
  const lines = text.split(/\r?\n/);
  const firstContentLine = lines.find((line) => line.trim().length > 0) ?? "";
  const headerCells = splitDelimited(firstContentLine).map(normalizeKey);

  // An explicit ID column, or a header row with an "id" column, means CSV with a header row.
  if (options.idField || (headerCells.includes("id") && headerCells.length > 1)) {
    return { format: "csv", entries: recordEntries(parseCsvText(text), options) };
  }

  // Otherwise: one document per line, "id" or "id,locale".
  const entries: RawEntry[] = [];
  lines.forEach((line, position) => {
    if (!line.trim() || line.trim().startsWith("#")) return;
    const [id, locale] = splitDelimited(line);
    entries.push({ entry: position + 1, id, locale: options.localeField === null ? undefined : locale });
  });
  // A lone header line "id" is not a document id.
  if (entries.length > 0 && normalizeKey(String(entries[0].id)) === "id" && !entries[0].locale) {
    entries.shift();
  }
  return { format: "list", entries };
}

/**
 * Parses the documents to delete. Accepted input:
 * - one ID per line, optionally followed by a locale: `sku-1` or `sku-1,fr`
 * - CSV with a header row: the ID comes from `options.idField` (default: a column named `id`)
 * - JSON: `["sku-1"]`, `[{"id":"sku-1","locale":"en"}]`, `{"operations":[...]}`, or objects keyed by `options.idField`
 * Entries without a locale use `defaultLocale`. Duplicate id + locale pairs are removed.
 */
export function parseDeleteKeys(
  text: string,
  defaultLocale: string = DEFAULT_LOCALE,
  options: DeleteKeyOptions = {},
): ParsedDeleteKeys {
  const trimmed = text.trim();
  if (!trimmed) {
    return { format: "list", keys: [], issues: [], duplicates: 0 };
  }

  const { format, entries } = isJsonText(trimmed)
    ? { format: "json" as const, entries: readJsonEntries(trimmed, options) }
    : readTextEntries(text, options);
  const fallbackLocale = defaultLocale.trim();

  const keys: DocumentKey[] = [];
  const issues: DeleteKeyIssue[] = [];
  const seen = new Set<string>();
  let duplicates = 0;

  for (const entry of entries) {
    const id = toKeyString(entry.id);
    if (!id) {
      issues.push({
        entry: entry.entry,
        value: describe(entry.id),
        message:
          entry.id === undefined || entry.id === null || (typeof entry.id === "string" && !entry.id.trim())
            ? "ID is empty."
            : "ID must be text or a number.",
      });
      continue;
    }

    const locale = toKeyString(entry.locale) || fallbackLocale;
    const composite = `${id}\u0000${locale}`;
    if (seen.has(composite)) {
      duplicates += 1;
      continue;
    }
    seen.add(composite);
    keys.push({ id, locale });
  }

  return { format, keys, issues, duplicates };
}

/** Builds delete operations for the push endpoint. `fields` is intentionally never included. */
export function buildDeleteOperations(keys: DocumentKey[]): DeleteOperation[] {
  return keys.map(({ id, locale }) => ({ action: "delete", id, ...(locale ? { locale } : {}) }));
}

/**
 * Server-side guard: accepts only well-formed delete operations and rebuilds them from scratch,
 * so nothing other than action/id/locale can reach the ingestion API through the delete route.
 */
export function sanitizeDeleteOperations(input: unknown): {
  operations: DeleteOperation[];
  errors: Array<{ position: number; message: string }>;
} {
  const operations: DeleteOperation[] = [];
  const errors: Array<{ position: number; message: string }> = [];

  if (!Array.isArray(input)) {
    return { operations, errors: [{ position: 0, message: "operations must be an array." }] };
  }

  input.forEach((item, position) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push({ position, message: "Operation must be an object." });
      return;
    }

    const record = item as Record<string, unknown>;
    if (record.action !== undefined && record.action !== "delete") {
      errors.push({ position, message: `Only "delete" operations are accepted here, received "${String(record.action)}".` });
      return;
    }

    const id = toKeyString(record.id);
    if (!id) {
      errors.push({ position, message: "Operation is missing an id." });
      return;
    }

    const locale = toKeyString(record.locale);
    operations.push({ action: "delete", id, ...(locale ? { locale } : {}) });
  });

  return { operations, errors };
}
