# SitecoreAI Search Ingestion App

This app is a lightweight ingestion tool for pushing external CSV/JSON data into a SitecoreAI search index using the Sitecore push ingestion API, and for removing documents from it.

It has two tabs.

**Ingest** lets a user:
- upload CSV or JSON files, or paste content directly into the UI
- select the target Sitecore push source/index
- choose the ID column, an optional locale column, and a default locale from the locales configured on the push source
- map each source field to a target index field from a dropdown
- preview the mapped documents before pushing
- push records into SitecoreAI in real time and download a CSV of any failures

**Delete** lets a user:
- enter, upload, or reuse (from the ingest preview) the IDs to delete, with any column as the ID or locale
- see which records exist in the index before anything is deleted, and choose which ones to delete
- confirm the delete, then check that the records are gone from the index

## What this app does

The app is designed for the workflow below:

1. Read external content from CSV or JSON
2. Parse and normalize the data
3. Discover the selected index schema / field metadata
4. Map incoming fields to Sitecore fields
5. Build the Sitecore push payload
6. Send the data to the push ingestion API

The main user experience is in [app/page.tsx](app/page.tsx).

## Runtime modes

The app detects how it is running when the page loads (`getRuntimeMode()` in [lib/runtime-mode.ts](lib/runtime-mode.ts)). If the page is inside an iframe, it runs in Marketplace mode. Otherwise it runs in local dev mode. The header shows the current mode.

| | Marketplace mode | Local dev mode |
|---|---|---|
| When | App opened inside SitecoreAI (iframe) | App opened directly at `http://localhost:3000` |
| Index dropdown | Search Configuration API via the Marketplace SDK, **push sources only** | `IndexDropdown.txt`, or `SEARCH_INDEX_ID` if the file is missing |
| Index schema | Fields from the same SDK response | `/api/sitecore-index` (server credentials, falling back to `SearchSourceConfig.txt`) |
| Locales (Default locale dropdown) | `locales` from the same SDK response | `locales` returned by `/api/sitecore-index` (same sources as the schema) |
| Auth for metadata | The SitecoreAI host, using the app's **API access** | `CLIENT_ID`/`CLIENT_SECRET`, tokens, or API key from `.env.local.ts` |
| Push and delete | `/api/sitecore-push` and `/api/sitecore-delete` with the server's push API key | Same |
| Existence check (Delete tab) | `/api/sitecore-lookup` with the host's Sitecore context ID | `/api/sitecore-lookup` with `SITECORE_EDGE_CONTEXT_ID` |

### Marketplace mode in detail

1. The page connects to the host with `ClientSDK.init({ target: window.parent, modules: [XMC] })`. The `XMC` module is required; without it the `xmc.*` queries are unavailable.
2. It reads `application.context` and takes the Sitecore context ID from `resourceAccess[].context.live` (with `preview` and the deprecated `resources` as fallbacks).
3. It calls `xmc.search.getConfigs` with that `sitecoreContextId`.
4. It keeps only configs whose `sourceType` is `push`, because other source types can't receive pushed content. Those configs fill the dropdown. The selected config's `fields` fill the schema table, and its `locales` fill the **Default locale** dropdowns on both tabs.
5. When you generate a preview, the page sends the loaded fields to `/api/sitecore-ingest` as `schemaFields`. The server's credentials usually can't read search config, so the server uses these fields instead of looking the schema up itself.

In Marketplace mode the app never uses the local fallback files. If any step fails, the **Marketplace search config** panel shows which step failed and the error (console lines are prefixed with `[marketplace]`).

### Local dev mode in detail

The server-side metadata lookup ([app/api/sitecore-index/route.ts](app/api/sitecore-index/route.ts)) tries, in order:

1. the Search Configuration API through the XMC SDK on the server, using a client-credentials token
2. a list of candidate URLs derived from `SCAI_CONFIG_URL` / `SCAI_BASE_URL`
3. the local `SearchSourceConfig.txt` file

When step 3 is used, the schema panel shows an amber **Local fallback** badge with the reason (for example `403 insufficient scopes`) instead of **Connected**. The **Schema source** row shows where the fields came from: `marketplace-sdk`, `push-index-marketplace-sdk`, `push-index`, or `push-index-local-fallback`.

## Setting up the app in SitecoreAI

1. Register the app with a URL that matches how the dev server is running:
   - `http://localhost:3000` for `npm run dev`, or
   - `https://localhost:3000` only if you start the server with `npx next dev --experimental-https`.
2. Under **API access**, select **SitecoreAI APIs** (this includes the *Search Configuration REST API*) and save.
3. Install the app in the target environment. If you change API access after installing, update or reinstall the app so `application.context` includes `resourceAccess`.
4. Open the app in SitecoreAI. The **Marketplace search config** panel should show `Loaded N config(s) via xmc.search.getConfigs.`

API access granted to the Marketplace app applies only to calls made through the host (Marketplace mode). It does **not** add permissions to the API client in `CLIENT_ID`/`CLIENT_SECRET`. For live metadata in local dev mode, that client needs Search configuration read access of its own.

## Field mapping

After **Generate preview**, the **Mapping result** table lists every source field:

- **Target** is a dropdown of the fields of the selected index. A target that isn't in the index is shown as `<name> (not in index)`.
- Changing a target updates the row's **Type**, rewrites **Field map JSON** (source → target), and regenerates the preview so the document and push payload match the new mapping.
- If the regenerated preview fails validation, the error is shown and the mapping table stays editable. The stale payload is cleared, so **Push to SitecoreAI** stays disabled until the preview succeeds.

You can still edit **Field map JSON** by hand and click **Generate preview**.

## Upsert keys (add vs update)

Every record is pushed as an `upsert` operation. SitecoreAI adds the document when its `id` is new and replaces the existing document when the `id` (and locale) already exists. The app doesn't decide this itself; it only builds the key.

The **Upsert key** panel controls how the key is built:

- **ID column:** the source column whose value becomes the operation `id`. By default the app uses a column named `id` (case-insensitive). Text and numeric values are accepted.
- **Locale column** (optional): the source column holding each record's locale. This column is used only for the operation `locale` and is not pushed as an index field.
- **Default locale:** used when there is no locale column or a row's value is empty. It's a dropdown of the locales configured on the selected push source (see [Locales](#locales)).

Preview fails, and pushing is blocked, when:
- no ID column can be found (no `id` column and none selected), or
- a record has an empty ID, or
- two records share the same ID and locale.

Each problem is listed per record in the validation table. Records are never given position-based IDs (`record-1`, `record-2`, …), so importing a different file can't overwrite unrelated documents. The **Upsert keys** table in the preview lists the ID and locale that will be sent for each record.

Choose an ID column whose values are unique and stable across imports. Changing a record's ID creates a new document; the document with the old ID stays in the index.

## Locales

The **Default locale** field on both tabs is a dropdown bound to the selected push source's `locales` array in the Search Configuration API response, for example:

```json
{ "id": "f33d49b3-…", "name": "xc_push_dev", "sourceType": "push", "locales": ["en", "fr", "fr-CA"] }
```

- In Marketplace mode the list is read from `xmc.search.getConfigs`. In local dev mode it comes from `/api/sitecore-index`, which takes it from the same config API call or from `SearchSourceConfig.txt`. Entries can be strings or objects with a `code`/`locale` property; duplicates are dropped.
- The default is `en` if the source has it, otherwise the source's first locale. When you switch to a source that doesn't have the current locale, the field switches to a supported one automatically.
- While the config loads, the dropdown is disabled. If the config lists no locales, the field becomes a text box so you can still type one.
- **Ingest tab:** if a locale column holds a locale the source isn't configured for, the preview shows a warning listing those locales, because SitecoreAI may reject those records. If the default locale changes after the preview was generated (for example after switching source), **Push to SitecoreAI** is blocked until you generate the preview again, so the pushed locale always matches the source.
- **Delete tab:** entries without a locale use the selected default locale. Changing it invalidates the current review, so you have to run **Find records** again.

The helpers are `readConfigLocales`, `findConfigLocales`, and `resolveLocaleChoice` in [lib/search-config.ts](lib/search-config.ts); the dropdown is [components/locale-select.tsx](components/locale-select.tsx).

## Deleting documents

The **Delete** tab removes documents from a push source. SitecoreAI has no separate delete endpoint: the app sends `delete` operations to the same push endpoint used for upserts (`POST {SCAI_BASE_URL}/v1/index/{config_id}/push`, `Authorization: ApiKey …`):

```json
{ "operations": [{ "action": "delete", "id": "sku-10432", "locale": "en" }] }
```

Delete operations never include `fields`. `locale` is required when the source has locales configured. Deleting one locale leaves the document's other locales in the index.

Workflow:

1. Pick the push source and the **Default locale**. The push source selection is shared with the Ingest tab, and the locale dropdown lists that source's configured locales.
2. Enter the documents to delete. You can:
   - type one ID per line, optionally followed by a locale (`sku-1` or `sku-1,fr`)
   - upload a CSV with an `id` column and an optional `locale` column
   - upload JSON: `["sku-1"]`, `[{"id":"sku-1","locale":"en"}]`, or `{"operations":[…]}`
   - click **Use IDs from ingest preview** to load the keys of the current Ingest preview
3. In **Delete key**, choose the **ID column** (and optionally the **Locale column**) when your input doesn't have columns named `id`/`locale`. The delete ID is the operation `id` the document was pushed with, which is the value of the **ID column** chosen on the Ingest tab. It doesn't need to be a field in the index schema. Choosing a column makes the first line a header row; the same applies to JSON object properties.
4. Click **Find records**. Entries without an ID are skipped, duplicate ID + locale pairs are removed, and entries without a locale get the **Default locale**. The app then looks up every ID + locale in the selected push source (see [Existence check](#existence-check)) and shows:
   - **Records that will be deleted**: the documents that exist, with title, URL, and all retrievable fields. Each row has a checkbox; clear it to keep that document.
   - **Not found**: IDs with no matching document. These are never sent.
5. Type `DELETE` and confirm. Only checked records that were found are deleted. If you change the input, the columns, the locale, or the index after the check, you have to run **Find records** again.
6. Read the **Deletion report**, then the **Verification** panel. After the delete, the app looks the records up again and lists any that are still in the index. The index can take a few minutes to update, so use **Check again** if records are still listed.

### Existence check

The Ingestion API can only write, so [app/api/sitecore-lookup/route.ts](app/api/sitecore-lookup/route.ts) uses the SitecoreAI Search API (`POST https://edge-platform.sitecorecloud.io/v1/search` with the `x-sitecore-contextid` header, the same call `@sitecore-content-sdk/search` makes). Each search result includes `sc_item_id` (the push `id`) and `sc_locale`. The Search API can't filter by ID, so the route pages through the index 500 documents at a time per locale and stops once every ID is found. It scans at most 20,000 documents per locale; IDs it couldn't reach are reported as not checked and are never deleted.

- Context ID: the Marketplace host's Sitecore context ID in Marketplace mode, otherwise `SITECORE_EDGE_CONTEXT_ID`. Set `SITECORE_EDGE_URL` to override the Edge URL.
- Only published, searchable documents are returned, so a document pushed a moment ago may not be found yet.

Deletes are batched the same way as pushes (up to 50 operations and 500 KiB per request, 3 requests at a time). The [app/api/sitecore-delete/route.ts](app/api/sitecore-delete/route.ts) route accepts only `delete` operations and rebuilds each one from `id` and `locale`. It requires an explicit `indexId` and never falls back to `SEARCH_INDEX_ID`. `/api/sitecore-push` rejects `delete` operations.

The Ingestion API has no "delete all" operation, and push sources don't keep a list of submitted documents. To remove everything, delete every ID you pushed, for example by uploading the original import file. SitecoreAI returns `succeeded: true` for a delete even when no document has that ID and locale (verified against the API), so **Accepted** in the report doesn't prove a document was removed. That's why the app checks the index before and after deleting.

## Creating push sources and changing fields

Push sources, their fields, field types, and the Searchable / Filterable / Sortable / Facet settings can't be created or changed through an API. They are managed in the SitecoreAI UI (**Content > Search sources > Create Source > Push Source**), and the source must be published before content is pushed.

| Task | API? |
|---|---|
| Read sources, fields, field settings, and locales | Yes: Search Configuration API (`xmc.search.getConfigs`, `GET /v1/config`), used by this app |
| Push or delete documents | Yes: Ingestion API (`POST /v1/index/{config_id}/push`) |
| Create a push source, add fields, change a field's type or settings, publish | No: SitecoreAI UI only. The Push API can't create fields. |

Push sources don't keep the documents you've sent. If a source has to be recreated or rebuilt after a schema change, push the full data set again, for example from the original import file.

## Project structure

- [app/page.tsx](app/page.tsx) – main UI: runtime mode detection, Marketplace SDK calls, Ingest/Delete tabs, upload/paste, mapping, preview, and push
- [app/api/sitecore-ingest/route.ts](app/api/sitecore-ingest/route.ts) – parses incoming data and builds the mapping preview; accepts an optional `schemaFields` array from the client
- [app/api/sitecore-index/route.ts](app/api/sitecore-index/route.ts) – server-side index field and locale metadata lookup (local dev mode)
- [app/api/sitecore-index-options/route.ts](app/api/sitecore-index-options/route.ts) – index dropdown options from `IndexDropdown.txt` (local dev mode)
- [app/api/sitecore-push/route.ts](app/api/sitecore-push/route.ts) – sends final documents to the Sitecore push API
- [app/api/sitecore-delete/route.ts](app/api/sitecore-delete/route.ts) – sends validated `delete` operations to the Sitecore push API
- [app/api/sitecore-lookup/route.ts](app/api/sitecore-lookup/route.ts) – checks which IDs exist in an index (Search API), used before and after deleting
- [lib/index-lookup.ts](lib/index-lookup.ts) – pages through the Search API and matches documents by `sc_item_id` / `sc_locale`
- [components/delete-panel.tsx](components/delete-panel.tsx) – Delete tab: input, review, confirmation, deletion report, and verification
- [components/locale-select.tsx](components/locale-select.tsx) – Default locale dropdown bound to the push source's configured locales (text box when none are listed); used by both tabs
- [components/operation-report.tsx](components/operation-report.tsx) – shared stat tiles and push/delete report panel
- [components/ui/](components/ui/) – Sitecore Blok components (including `tabs`)
- [lib/delete-operations.ts](lib/delete-operations.ts) – browser-safe parsing of delete lists and building/validation of delete operations
- [lib/push-request.ts](lib/push-request.ts) – server-side batch sender with retries and 413 splitting (shared by push and delete)
- [lib/push-client.ts](lib/push-client.ts) – browser-side batch runner and report builder (shared by push and delete)
- [lib/ingestion.ts](lib/ingestion.ts) – CSV/JSON parsing, normalization, and mapping logic
- [lib/search-config.ts](lib/search-config.ts) – browser-safe helpers for Search Configuration API responses: config extraction, push-source filter, field normalization, locale reading and fallback, context ID resolution
- [lib/runtime-mode.ts](lib/runtime-mode.ts) – Marketplace vs local mode detection
- [lib/sitecore-env.ts](lib/sitecore-env.ts) – env config loading, auth/token handling, URL generation, and push payload building (server only)

## Tech stack

- Next.js 16
- React 19
- TypeScript
- Sitecore Marketplace SDK (`@sitecore-marketplace-sdk/client`, `@sitecore-marketplace-sdk/xmc`)
- [Sitecore Blok](https://blok.sitecore.com/) design system (shadcn/ui registry, Radix UI, Tailwind CSS v4)
- SitecoreAI push ingestion API
- Vitest

### UI components (Blok)

The UI uses Sitecore Blok components, which are copied into [components/ui/](components/ui/) by the shadcn CLI. The Blok theme tokens (colors, radii, shadows, `.dark`) are in [app/globals.css](app/globals.css). [components.json](components.json) registers Blok as `@blok`, so you can add more components with:

```bash
npx shadcn@latest add @blok/<component>   # for example @blok/tabs, @blok/dialog
```

Notes:
- `Card` uses a `style` prop for its variant (`flat`, `outline`, `filled`), not for inline CSS.
- Radix `Select` doesn't allow `""` as an item value. The ID and locale column selects use the sentinels `__auto__` and `__none__` for "no column".
- The theme is light by default. To use Blok's dark theme, add the `dark` class to `<html>`.

## Environment variables

Server-side settings are read from `.env.local.ts` in the app folder. [lib/sitecore-env.ts](lib/sitecore-env.ts) parses it with the file system and copies values into `process.env` when they aren't already set. Next.js does not load this file itself, and `.gitignore` excludes `.env*`, so on any other host set the same values as real environment variables.

```ts
SEARCH_INDEX_ID=your_index_id
SITECORE_EDGE_CONTEXT_ID=your_context_id
SCAI_BASE_URL=https://your-sitecoreai-push-url
SCAI_CONFIG_URL=https://your-sitecoreai-config-url
SCAI_API_KEY=your_api_key
SCAI_TOKEN=your_bearer_token
SCAI_CONFIG_TOKEN=your_config_token
CLIENT_ID=your_client_id
CLIENT_SECRET=your_client_secret
```

| Variable | Used for |
|---|---|
| `SCAI_BASE_URL`, `SCAI_API_KEY` | Push ingestion API (both modes) |
| `SCAI_CONFIG_URL`, `SCAI_CONFIG_TOKEN` / `SCAI_TOKEN` | Server-side metadata lookup (local dev mode) |
| `CLIENT_ID`, `CLIENT_SECRET` | Client-credentials token for the server-side metadata lookup |
| `SEARCH_INDEX_ID` | Default index when `IndexDropdown.txt` is missing |
| `SITECORE_EDGE_CONTEXT_ID` | Context ID for the server-side XMC SDK call, and for the Delete tab's existence check in local dev mode |
| `SITECORE_EDGE_URL` (optional) | Overrides the Search API URL used by the existence check (default `https://edge-platform.sitecorecloud.io`) |

## Local fallback files

Both files are looked up in the parent folder (`../`) first, then in the app folder:

- `SearchSourceConfig.txt` – saved metadata for a push source (fields and `locales`), used when the live metadata lookup fails
- `IndexDropdown.txt` – JSON array of `{ "name", "sourceId" }` entries for the dropdown

They are used in local dev mode only. Each entry in `IndexDropdown.txt` needs its own `sourceId`; entries that share one load the same schema. `SearchSourceConfig.txt` describes a single source, so when the fallback is used every source in the dropdown gets that source's fields and locales.

## Data flow

### 1. User input
The user either:
- uploads a CSV/JSON file, or
- pastes raw data into the UI

### 2. Parsing
The ingestion layer parses the file content and extracts rows/documents.

### 3. Schema discovery
The app loads the selected index's field metadata (see [Runtime modes](#runtime-modes)) so the mapping can be aligned with Sitecore fields.

### 4. Mapping and preview
Each source field is matched to a target field from the field map, or by name if it isn't in the map. The user can change targets in the mapping table, and the preview updates.

### 5. Final push
The push API receives a structured operation payload shaped like:

```json
{
  "operations": [
    {
      "action": "upsert",
      "id": "record-1",
      "locale": "en",
      "sc_url": "https://example.com/article/record-1",
      "fields": {
        "title": "Sample title",
        "description": "Sample description"
      }
    }
  ]
}
```

Important notes:
- raw records are converted into Sitecore operation objects
- IDs must be valid and unique
- `url` is usually stored in `fields` and/or `sc_url`
- arrays and numbers are normalized before push

## How to run locally

```bash
npm install
npm run dev
```

Then open:

```text
http://localhost:3000
```

## Tests and build validation

```bash
npx vitest run
npm run build
```

Unit tests cover ingestion parsing and upsert keys ([lib/ingestion.test.ts](lib/ingestion.test.ts)), Marketplace field normalization and runtime overrides ([lib/sitecore-env.test.ts](lib/sitecore-env.test.ts)), the search config helpers including locales ([lib/search-config.test.ts](lib/search-config.test.ts)), delete-list parsing ([lib/delete-operations.test.ts](lib/delete-operations.test.ts)), and the index lookup ([lib/index-lookup.test.ts](lib/index-lookup.test.ts)).

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| App doesn't load inside SitecoreAI | The registered URL scheme doesn't match the dev server (`https://` registered, server running on `http://`) |
| Panel: `application.context has no resourceAccess entry` | API access isn't saved, or the app wasn't updated/reinstalled after changing it |
| Panel: `…but none with sourceType "push"` | The environment has no push sources, or `sourceType` isn't at the top level of each config |
| Panel: `Search Configuration API failed (…)` | The host rejected the call; check the app's API access for this environment |
| **Local fallback** badge with `403 insufficient scopes` (local dev mode) | The `CLIENT_ID` API client has no Search configuration read access |
| Default locale is a text box instead of a dropdown | The selected config has no `locales`, the config couldn't be loaded, or (local dev mode) the dev server is serving stale code after an update; restart `npm run dev` |
| Preview warns that records use unsupported locales | The locale column contains locales the push source isn't configured for; fix the data or add the locale to the source in SitecoreAI |
| Push blocked: "Generate the preview again" | The default locale changed (for example after switching source) since the preview was built |
| Delete tab: every ID is **Not found** | Wrong ID column, wrong locale, or wrong push source; or the documents were pushed moments ago and aren't searchable yet |
| Push fails for an index selected in Marketplace mode | The config ID from the Search Configuration API may differ from the index ID expected in the push URL (`…/index/<id>/push`) |

## Notes for maintainers

Most of the real logic is not in the front-end markup only. The actual work is split across:
- UI flows and Marketplace SDK calls in [app/page.tsx](app/page.tsx), with the Delete tab in [components/delete-panel.tsx](components/delete-panel.tsx)
- Search Configuration API helpers in [lib/search-config.ts](lib/search-config.ts)
- data preparation in [lib/ingestion.ts](lib/ingestion.ts)
- auth and config resolution in [lib/sitecore-env.ts](lib/sitecore-env.ts)
- Sitecore request execution in [app/api/sitecore-push/route.ts](app/api/sitecore-push/route.ts), [app/api/sitecore-delete/route.ts](app/api/sitecore-delete/route.ts), and [lib/push-request.ts](lib/push-request.ts)
- index lookups in [lib/index-lookup.ts](lib/index-lookup.ts)

Keep [lib/search-config.ts](lib/search-config.ts) and [lib/delete-operations.ts](lib/delete-operations.ts) free of Node.js imports; the page imports them in the browser. Server-only code belongs in [lib/sitecore-env.ts](lib/sitecore-env.ts).
