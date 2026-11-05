import { readIndexDropdownOptions } from "@/lib/sitecore-env";

export async function GET() {
  const options = readIndexDropdownOptions();

  if (!options.ok) {
    return Response.json(
      {
        ok: false,
        message: options.message ?? "Unable to load index dropdown.",
      },
      { status: 404 },
    );
  }

  return Response.json({
    ok: true,
    options: options.options ?? [],
    defaultIndexId: options.defaultIndexId ?? options.options?.[0]?.sourceId ?? "",
  });
}
