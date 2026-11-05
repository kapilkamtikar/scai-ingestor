import Papa from "papaparse";

export type SitecoreField = {
  name: string;
  type: string;
  rawType?: string;
  description?: string;
};

export type SourceRecord = Record<string, unknown>;

export type FieldMap = Record<string, string>;

export type ValidationIssue = {
  sourceField: string;
  targetField: string;
  type: string;
  message: string;
  recordIndex: number;
};

export function normalizeKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function detectDelimiter(csvText: string): string {
  const sample = csvText
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(0, 5)
    .join("\n");

  const candidates = [",", "\t", ";", "|"];

  let bestDelimiter = ",";
  let bestScore = -1;

  for (const delimiter of candidates) {
    const score = sample
      .split("\n")
      .filter(Boolean)
      .reduce((total, line) => total + (line.split(delimiter).length - 1), 0);

    if (score > bestScore) {
      bestScore = score;
      bestDelimiter = delimiter;
    }
  }

  return bestDelimiter;
}

export function parseCsvText(csvText: string): SourceRecord[] {
  const delimiter = detectDelimiter(csvText);
  const result = Papa.parse<Record<string, string | number | boolean | null | undefined>>(csvText, {
    header: true,
    skipEmptyLines: true,
    delimiter,
    transformHeader: (header) => header.trim(),
    transform: (value) => (typeof value === "string" ? value.trim() : value),
  });

  if (result.errors.length > 0 && result.data.length === 0) {
    throw new Error(result.errors[0]?.message ?? "Unable to parse CSV data.");
  }

  return result.data
    .map((row) => {
      const cleaned = Object.fromEntries(
        Object.entries(row).filter(([key]) => key !== "__parsed_extra" && key !== "__parsed_extra__"),
      );

      return cleaned;
    })
    .filter((row) =>
      Object.values(row).some((value) => value !== undefined && value !== null && String(value).trim() !== ""),
    );
}

export function parseJsonText(jsonText: string): SourceRecord[] {
  const parsed = JSON.parse(jsonText);

  if (Array.isArray(parsed)) {
    return parsed.filter((item) => item && typeof item === "object") as SourceRecord[];
  }

  if (parsed && typeof parsed === "object") {
    if (Array.isArray((parsed as Record<string, unknown>).records)) {
      return ((parsed as Record<string, unknown>).records as SourceRecord[]).filter(
        (item) => item && typeof item === "object",
      );
    }

    return [parsed as SourceRecord];
  }

  throw new Error("JSON payload must be an array or object.");
}

function isScalarValue(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function isValueCompatibleWithSchema(value: unknown, typeName: string | undefined): boolean {
  const expectedType = (typeName ?? "string").toLowerCase();

  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return true;
  }

  if (expectedType === "tags") {
    if (Array.isArray(value)) {
      return value.every((item) => isScalarValue(item));
    }

    return isScalarValue(value);
  }

  if (["double", "float", "number", "int", "integer"].includes(expectedType)) {
    if (typeof value === "number") {
      return Number.isFinite(value);
    }

    if (typeof value === "string") {
      return value.trim() !== "" && !Number.isNaN(Number(value.trim()));
    }

    return false;
  }

  if (expectedType === "boolean") {
    if (typeof value === "boolean") {
      return true;
    }

    if (typeof value === "string") {
      return ["true", "false", "yes", "no", "1", "0"].includes(value.trim().toLowerCase());
    }

    return false;
  }

  if (expectedType === "string") {
    return isScalarValue(value);
  }

  return true;
}

function collectValidationIssues(records: SourceRecord[], mappedFields: Array<{ sourceField: string; targetField: string; type: string }>): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  records.forEach((record, recordIndex) => {
    mappedFields.forEach(({ sourceField, targetField, type }) => {
      const value = record[sourceField];
      if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
        return;
      }

      if (!isValueCompatibleWithSchema(value, type)) {
        issues.push({
          sourceField,
          targetField,
          type,
          recordIndex,
          message: `Expected ${type} for ${sourceField} but received ${typeof value}.`,
        });
      }
    });
  });

  return issues;
}

function normalizePushFieldValue(value: unknown): unknown {
  if (value === undefined || value === null) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizePushFieldValue(item)).join(",");
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (typeof value === "string") {
    return value.trim();
  }

  return value;
}

export function normalizePushOperation(operation: Record<string, unknown>): Record<string, unknown> {
  const fields =
    operation && typeof operation.fields === "object" && operation.fields !== null
      ? (operation.fields as Record<string, unknown>)
      : operation;

  const normalizedFields = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, normalizePushFieldValue(value)]),
  );

  return {
    ...operation,
    fields: normalizedFields,
  };
}

/** Upsert key for one document: SitecoreAI adds a new document or replaces the existing one with the same id/locale. */
export type DocumentKey = { id: string; locale: string };

export const DEFAULT_LOCALE = "en";

/** Converts a source value to a document id/locale string; numbers are accepted, objects/arrays are not. */
export function toKeyString(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  return "";
}

/**
 * Picks the source column that holds the record id: the explicit choice if given,
 * otherwise a column literally named "id" (case-insensitive).
 */
export function resolveIdField(sourceFields: string[], requested?: string): string | undefined {
  const explicit = requested?.trim();
  if (explicit) {
    return sourceFields.includes(explicit) ? explicit : undefined;
  }

  return sourceFields.find((field) => normalizeKey(field) === "id");
}

/** Builds one upsert key per record and reports empty, invalid, or duplicate (id + locale) keys. */
export function resolveDocumentKeys(
  records: SourceRecord[],
  idField: string,
  localeField: string | undefined,
  defaultLocale: string,
): { keys: DocumentKey[]; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const firstSeen = new Map<string, number>();

  const keys = records.map((record, recordIndex) => {
    const rawId = record[idField];
    const id = toKeyString(rawId);
    const locale = (localeField ? toKeyString(record[localeField]) : "") || defaultLocale;

    if (!id) {
      issues.push({
        sourceField: idField,
        targetField: "id",
        type: "key",
        recordIndex,
        message:
          rawId === undefined || rawId === null || (typeof rawId === "string" && rawId.trim() === "")
            ? "ID is empty."
            : `ID must be text or a number, received ${Array.isArray(rawId) ? "array" : typeof rawId}.`,
      });
      return { id, locale };
    }

    const compositeKey = `${id}\u0000${locale}`;
    const previousIndex = firstSeen.get(compositeKey);
    if (previousIndex !== undefined) {
      issues.push({
        sourceField: idField,
        targetField: "id",
        type: "key",
        recordIndex,
        message: `Duplicate ID "${id}" (locale ${locale}); same as record ${previousIndex + 1}.`,
      });
    } else {
      firstSeen.set(compositeKey, recordIndex);
    }

    return { id, locale };
  });

  return { keys, issues };
}

export function buildCanonicalPushOperations(
  documents: Array<Record<string, unknown>>,
  keys?: DocumentKey[],
): Array<Record<string, unknown>> {
  return documents.map((document, index) => {
    const key = keys?.[index];
    const idValue = key?.id || toKeyString(document.id) || `record-${index + 1}`;

    const scUrl =
      typeof document.sc_url === "string" && document.sc_url.trim()
        ? document.sc_url.trim()
        : typeof document.url === "string" && document.url.trim()
          ? document.url.trim()
          : undefined;

    const normalizedDocument = Object.fromEntries(
      Object.entries(document).map(([key, value]) => [key, normalizePushFieldValue(value)]),
    );

    return normalizePushOperation({
      action: "upsert",
      id: String(idValue),
      locale: key?.locale || DEFAULT_LOCALE,
      ...(scUrl ? { sc_url: scUrl } : {}),
      fields: normalizedDocument,
    });
  });
}

export function buildMapPreview({
  records,
  schema,
  fieldMap = {},
  idField: requestedIdField,
  localeField: requestedLocaleField,
  defaultLocale: requestedDefaultLocale,
}: {
  records: SourceRecord[];
  schema: SitecoreField[];
  fieldMap?: FieldMap;
  /** Source column holding the unique record id. Defaults to a column named "id". */
  idField?: string;
  /** Optional source column holding each record's locale. */
  localeField?: string;
  /** Locale used when there is no locale column or a row's value is empty. */
  defaultLocale?: string;
}) {
  const allSourceFields = new Set<string>();

  records.forEach((record) => {
    Object.keys(record).forEach((fieldName) => allSourceFields.add(fieldName));
  });

  const mappedFields = Array.from(allSourceFields).map((sourceField) => {
    const normalizedSource = normalizeKey(sourceField);
    const resolvedTarget =
      fieldMap[sourceField] ??
      fieldMap[normalizeKey(sourceField)] ??
      Object.entries(fieldMap).find(([sourceKey]) => normalizeKey(sourceKey) === normalizedSource)?.[1] ??
      schema.find((field) => normalizeKey(field.name) === normalizedSource)?.name ??
      schema.find((field) => normalizeKey(field.name) === normalizeKey(sourceField))?.name ??
      sourceField;

    const schemaField = schema.find((field) => normalizeKey(field.name) === normalizeKey(resolvedTarget)) ??
      schema.find((field) => normalizeKey(field.name) === normalizedSource);

    return {
      sourceField,
      targetField: resolvedTarget,
      type: schemaField?.type ?? "string",
    };
  });

  const validationIssues = collectValidationIssues(records, mappedFields);
  if (validationIssues.length > 0) {
    const summary = validationIssues
      .slice(0, 5)
      .map(
        (issue) =>
          `record ${issue.recordIndex + 1}: "${issue.sourceField}" -> "${issue.targetField}" (${issue.type}) - ${issue.message}`,
      )
      .join("; ");

    const error = new Error(`Invalid JSON values found: ${summary}`) as Error & { validationIssues?: ValidationIssue[] };
    error.validationIssues = validationIssues;
    throw error;
  }

  const sourceFieldList = Array.from(allSourceFields);
  const idField = resolveIdField(sourceFieldList, requestedIdField);
  const localeField = requestedLocaleField?.trim() || undefined;
  const defaultLocale = requestedDefaultLocale?.trim() || DEFAULT_LOCALE;

  if (!idField) {
    const error = new Error(
      requestedIdField?.trim()
        ? `ID column "${requestedIdField.trim()}" was not found in the source data.`
        : `Select the ID column that uniquely identifies each record (no column named "id" was found). SitecoreAI uses it to decide whether a record is added or updated.`,
    ) as Error & { validationIssues?: ValidationIssue[] };
    error.validationIssues = [];
    throw error;
  }

  if (localeField && !allSourceFields.has(localeField)) {
    const error = new Error(`Locale column "${localeField}" was not found in the source data.`) as Error & {
      validationIssues?: ValidationIssue[];
    };
    error.validationIssues = [];
    throw error;
  }

  const { keys, issues: keyIssues } = resolveDocumentKeys(records, idField, localeField, defaultLocale);
  if (keyIssues.length > 0) {
    const error = new Error(
      `${keyIssues.length} record(s) have a missing or duplicate ID in column "${idField}". Each record needs a unique ID so it can be added or updated.`,
    ) as Error & { validationIssues?: ValidationIssue[] };
    error.validationIssues = keyIssues;
    throw error;
  }

  const documents = records.map((record) => {
    const output: Record<string, unknown> = {};

    mappedFields.forEach(({ sourceField, targetField }) => {
      // The locale column becomes the operation's locale, not an index field.
      if (sourceField === localeField) {
        return;
      }

      const value = record[sourceField];
      if (value !== undefined && value !== null && String(value).trim() !== "") {
        output[targetField] = value;
      }
    });

    return output;
  });

  const operations = buildCanonicalPushOperations(documents, keys);

  return {
    sourceFields: sourceFieldList,
    mappedFields,
    documents,
    idField,
    localeField,
    defaultLocale,
    keys,
    pushPayload: {
      operation: "upsert",
      source: "external-import",
      mappedFields,
      operations,
    },
  };
}
