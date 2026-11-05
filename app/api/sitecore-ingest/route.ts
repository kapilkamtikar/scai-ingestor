import { buildMapPreview, parseCsvText, parseJsonText, type SitecoreField } from "@/lib/ingestion";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      sourceText?: string;
      sourceType?: "csv" | "json";
      fieldMap?: Record<string, string>;
      indexId?: string;
      // Schema already resolved in the browser (e.g. via the Marketplace SDK); skips the server-side lookup.
      schemaFields?: SitecoreField[];
      // Upsert key options: which source column is the record id / locale, and the fallback locale.
      idField?: string;
      localeField?: string;
      defaultLocale?: string;
    };

    const sourceText = (body.sourceText ?? "").trim();
    const sourceType = body.sourceType ?? "csv";
    const selectedIndexId = (body.indexId ?? "").trim();

    if (!sourceText) {
      return Response.json({ ok: false, message: "Missing sourceText for CSV or JSON input." }, { status: 400 });
    }

    let indexData: { ok?: boolean; fields?: SitecoreField[]; message?: string };

    if (Array.isArray(body.schemaFields) && body.schemaFields.length > 0) {
      indexData = { ok: true, fields: body.schemaFields };
    } else {
      const indexUrl = new URL("/api/sitecore-index", request.url);
      if (selectedIndexId) {
        indexUrl.searchParams.set("indexId", selectedIndexId);
      }

      const indexResponse = await fetch(indexUrl);
      indexData = (await indexResponse.json()) as { ok?: boolean; fields?: SitecoreField[]; message?: string };
    }

    if (!indexData.ok || !Array.isArray(indexData.fields) || indexData.fields.length === 0) {
      return Response.json(
        {
          ok: false,
          message: indexData.message ?? "Unable to load SitecoreAI index schema.",
        },
        { status: 502 },
      );
    }

    const records = sourceType === "json" ? parseJsonText(sourceText) : parseCsvText(sourceText);
    const preview = buildMapPreview({
      records,
      schema: indexData.fields,
      fieldMap: body.fieldMap ?? {},
      idField: body.idField,
      localeField: body.localeField,
      defaultLocale: body.defaultLocale,
    });

    return Response.json({
      ok: true,
      sourceType,
      recordCount: records.length,
      sourceFields: preview.sourceFields,
      mappedFields: preview.mappedFields,
      idField: preview.idField,
      localeField: preview.localeField,
      defaultLocale: preview.defaultLocale,
      keys: preview.keys,
      schemaFields: indexData.fields,
      documents: preview.documents,
      pushPayload: preview.pushPayload,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to map source records.";
    const validationIssues =
      error instanceof Error && "validationIssues" in error && Array.isArray((error as { validationIssues?: unknown }).validationIssues)
        ? ((error as { validationIssues?: unknown }).validationIssues as Array<Record<string, unknown>>)
        : [];

    return Response.json(
      {
        ok: false,
        message,
        validationIssues,
      },
      { status: 400 },
    );
  }
}
