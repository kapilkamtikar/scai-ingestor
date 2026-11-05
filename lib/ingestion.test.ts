import { describe, expect, it } from "vitest";
import { buildMapPreview, parseCsvText, parseJsonText } from "./ingestion";
import { buildPushOperations, buildSitecoreHeaders, buildSitecoreMetadataHeaders, getSitecoreConfig, getSitecoreConfigAccessToken, readFallbackSourceConfig } from "./sitecore-env";

describe("ingestion helpers", () => {
  it("parses CSV text to records", () => {
    const records = parseCsvText("title,category\nAlpha,News\nBeta,Events\n");

    expect(records).toEqual([
      { title: "Alpha", category: "News" },
      { title: "Beta", category: "Events" },
    ]);
  });

  it("parses JSON text to records", () => {
    const records = parseJsonText('[{"title":"Alpha","category":"News"},{"title":"Beta","category":"Events"}]');

    expect(records).toEqual([
      { title: "Alpha", category: "News" },
      { title: "Beta", category: "Events" },
    ]);
  });

  it("uses the same operation payload shape for CSV and JSON uploads", () => {
    const csvRows = parseCsvText("id,title,category,author\na-1,Alpha,News,Alice\nb-2,Beta,Events,Bob\n");
    const jsonRows = parseJsonText('[{"id":"a-1","title":"Alpha","category":"News","author":"Alice"},{"id":"b-2","title":"Beta","category":"Events","author":"Bob"}]');

    const csvPreview = buildMapPreview({
      records: csvRows,
      schema: [{ name: "title", type: "string" }, { name: "category", type: "string" }, { name: "author", type: "string" }],
    });

    const jsonPreview = buildMapPreview({
      records: jsonRows,
      schema: [{ name: "title", type: "string" }, { name: "category", type: "string" }, { name: "author", type: "string" }],
    });

    expect(csvPreview.pushPayload.operations).toEqual(jsonPreview.pushPayload.operations);
    expect(csvPreview.pushPayload.operations[0]).toMatchObject({
      action: "upsert",
      id: "a-1",
      locale: "en",
      fields: { title: "Alpha", category: "News", author: "Alice" },
    });
  });

  it("normalizes array and numeric values into the string form Sitecore accepts for push", () => {
    const preview = buildMapPreview({
      records: [{
        title: "Artificial Intelligence",
        url: "https://example.com/ai-guide",
        tags: ["AI", "Machine Learning", "Tech"],
        category: "Technology",
        created: 1711929600,
        updated: 1712016000,
      }],
      schema: [
        { name: "title", type: "string" },
        { name: "url", type: "string" },
        { name: "tags", type: "tags" },
        { name: "category", type: "tags" },
        { name: "created", type: "double" },
        { name: "updated", type: "double" },
      ],
      idField: "url",
    });

    expect(preview.pushPayload.operations[0]).toMatchObject({
      action: "upsert",
      id: "https://example.com/ai-guide",
      locale: "en",
      fields: {
        title: "Artificial Intelligence",
        url: "https://example.com/ai-guide",
        tags: "AI,Machine Learning,Tech",
        category: "Technology",
        created: "1711929600",
        updated: "1712016000",
      },
    });
  });

  it("parses tab-delimited CSV content without creating malformed parsed-extra fields", () => {
    const records = parseCsvText([
      "title\tdescription\turl\tauthor\ttags\tcategory\tcreated\tupdated\tcontent\theading\tmetakeywords\timage",
      "Sample News Article 01\tThis is sample description 1\thttps://example.com/news/sample-article-01\tAmit Sharma\tsitecore|search|ai\tNews\t1767866400.0\t1768046400.0\tSample content for record 1\tNews Sample Heading 01\tnews, sample, search\thttps://example.com/images/sample-image-01.jpg",
    ].join("\n"));

    expect(records).toHaveLength(1);
    expect(records[0].title).toBe("Sample News Article 01");
    expect(records[0].author).toBe("Amit Sharma");
    expect(records[0].tags).toBe("sitecore|search|ai");
    expect(records[0]).not.toHaveProperty("__parsed_extra");
  });

  it("creates mapped preview against target schema", () => {
    const records = [{ title: "Alpha", category: "News" }, { title: "Beta", category: "Events" }];
    const schema = [
      { name: "title", type: "string" },
      { name: "category", type: "string" },
      { name: "id", type: "string" },
    ];

    const preview = buildMapPreview({ records, schema, fieldMap: { title: "title", category: "category" }, idField: "title" });

    expect(preview.mappedFields).toEqual([
      { sourceField: "title", targetField: "title", type: "string" },
      { sourceField: "category", targetField: "category", type: "string" },
    ]);
    expect(preview.documents[0]).toEqual({ title: "Alpha", category: "News" });
    expect(preview.documents[1]).toEqual({ title: "Beta", category: "Events" });
  });

  it("preserves exact field casing from the Sitecore sample payload while matching schema names case-insensitively", () => {
    const schema = [
      { name: "Title", type: "string" },
      { name: "Description", type: "string" },
      { name: "Url", type: "string" },
      { name: "Author", type: "string" },
      { name: "Tags", type: "string" },
      { name: "Category", type: "string" },
      { name: "Created", type: "number" },
      { name: "Updated", type: "number" },
      { name: "Content", type: "string" },
      { name: "heading", type: "string" },
      { name: "MetaKeywords", type: "string" },
      { name: "Image", type: "string" },
    ];

    const records = [
      {
        Title: "Third Sample Document",
        Description: "This is a thired sample document pushed via the Sitecore AI Ingestion (Push) API for testing.",
        Url: "https://www.example.com/sample/hello-world",
        Author: "kk,sk",
        Tags: "1,2,3",
        Category: "blog,case study",
        Created: 0,
        Updated: 0,
        Content: "test content",
        heading: "test heading",
        MetaKeywords: "data,test",
        Image: "test.png",
      },
    ];

    const preview = buildMapPreview({ records, schema, idField: "Title" });

    expect(Object.keys(preview.documents[0])).toEqual([
      "Title",
      "Description",
      "Url",
      "Author",
      "Tags",
      "Category",
      "Created",
      "Updated",
      "Content",
      "heading",
      "MetaKeywords",
      "Image",
    ]);
    expect(preview.documents[0]).toEqual(records[0]);
  });

  it("rejects unsupported JSON values before generating the push payload", () => {
    const schema = [
      { name: "title", type: "string" },
      { name: "tags", type: "tags" },
      { name: "created", type: "double" },
    ];

    expect(() =>
      buildMapPreview({
        records: [{ title: { nested: "bad" }, tags: ["one", "two"], created: 1711929600 }],
        schema,
      }),
    ).toThrow(/title/i);

    expect(() =>
      buildMapPreview({
        records: [{ title: "Valid", tags: ["one", "two"], created: "1711929600" }],
        schema,
        idField: "title",
      }),
    ).not.toThrow();
  });

  it("loads the saved Sitecore source config as a local fallback schema", () => {
    const fallback = readFallbackSourceConfig();

    expect(fallback.ok).toBe(true);
    expect(fallback.fields?.length).toBeGreaterThan(0);
    expect(fallback.fields?.some((field) => field.name === "title")).toBe(true);
    expect(fallback.fields?.some((field) => field.name === "content")).toBe(true);
  });

  it("prefers config URL and config token for metadata discovery", () => {
    const original = {
      configUrl: process.env.SCAI_CONFIG_URL,
      configToken: process.env.SCAI_CONFIG_TOKEN,
      baseUrl: process.env.SCAI_BASE_URL,
      apiKey: process.env.SCAI_API_KEY,
      clientId: process.env.SCAI_CLIENT_ID,
      clientSecret: process.env.SCAI_CLIENT_SECRET,
    };

    process.env.SCAI_API_KEY = "test-api-key";
    process.env.SCAI_CONFIG_URL = "https://config.example.test/index/abc";
    process.env.SCAI_CONFIG_TOKEN = "config-token";
    process.env.SCAI_BASE_URL = "https://push.example.test/index/abc/push";

    try {
      const config = getSitecoreConfig();
      expect(config.configUrl).toBe("https://config.example.test/index/abc");
      expect(config.configToken).toBe("config-token");
      expect(buildSitecoreMetadataHeaders().Authorization).toBe("Bearer config-token");
      expect(buildSitecoreHeaders().Authorization).toBe("ApiKey test-api-key");
    } finally {
      if (original.configUrl === undefined) delete process.env.SCAI_CONFIG_URL;
      else process.env.SCAI_CONFIG_URL = original.configUrl;

      if (original.configToken === undefined) delete process.env.SCAI_CONFIG_TOKEN;
      else process.env.SCAI_CONFIG_TOKEN = original.configToken;

      if (original.baseUrl === undefined) delete process.env.SCAI_BASE_URL;
      else process.env.SCAI_BASE_URL = original.baseUrl;

      if (original.apiKey === undefined) delete process.env.SCAI_API_KEY;
      else process.env.SCAI_API_KEY = original.apiKey;

      if (original.clientId === undefined) delete process.env.SCAI_CLIENT_ID;
      else process.env.SCAI_CLIENT_ID = original.clientId;

      if (original.clientSecret === undefined) delete process.env.SCAI_CLIENT_SECRET;
      else process.env.SCAI_CLIENT_SECRET = original.clientSecret;
    }
  });


  it("uses ApiKey auth scheme and Sitecore push operation shape", () => {
    const original = process.env.SCAI_API_KEY;
    process.env.SCAI_API_KEY = "test-api-key";
    process.env.SCAI_BASE_URL = "https://example.test/push";

    try {
      const headers = buildSitecoreHeaders();
      expect(headers.Authorization).toBe("ApiKey test-api-key");

      const payload = buildPushOperations([
        { title: "Third Sample Document", description: "Example text", url: "https://example.test/sample" },
      ]);

      expect(payload).toEqual([
        {
          action: "upsert",
          id: "record-1",
          locale: "en",
          sc_url: "https://example.test/sample",
          fields: {
            title: "Third Sample Document",
            description: "Example text",
            url: "https://example.test/sample",
          },
        },
      ]);
    } finally {
      if (original === undefined) {
        delete process.env.SCAI_API_KEY;
      } else {
        process.env.SCAI_API_KEY = original;
      }
    }
  });
});

describe("upsert keys", () => {
  const schema = [{ name: "title", type: "string" }];

  it("auto-detects an id column and uses its value as the document id", () => {
    const preview = buildMapPreview({ records: parseCsvText("ID,title\nabc,Alpha\n"), schema });

    expect(preview.idField).toBe("ID");
    expect(preview.pushPayload.operations[0]).toMatchObject({ id: "abc", locale: "en" });
  });

  it("accepts numeric ids from JSON", () => {
    const preview = buildMapPreview({ records: parseJsonText('[{"id":42,"title":"Alpha"}]'), schema });

    expect(preview.pushPayload.operations[0]).toMatchObject({ id: "42" });
  });

  it("requires an id column instead of falling back to row positions", () => {
    expect(() => buildMapPreview({ records: [{ title: "Alpha" }], schema })).toThrow(/ID column/);
    expect(() => buildMapPreview({ records: [{ title: "Alpha" }], schema, idField: "missing" })).toThrow(/not found/);
  });

  it("reports empty and duplicate ids per record", () => {
    let issues: Array<{ recordIndex: number; message: string }> = [];
    try {
      buildMapPreview({
        records: [{ id: "a", title: "One" }, { id: "", title: "Two" }, { id: "a", title: "Three" }],
        schema,
      });
    } catch (error) {
      issues = (error as { validationIssues: typeof issues }).validationIssues;
    }

    expect(issues.map((issue) => issue.recordIndex)).toEqual([1, 2]);
    expect(issues[0].message).toMatch(/empty/);
    expect(issues[1].message).toMatch(/Duplicate ID "a".*record 1/);
  });

  it("uses a locale column for the operation locale, allows the same id per locale, and does not push it as a field", () => {
    const preview = buildMapPreview({
      records: parseCsvText("id,lang,title\na,en,Hello\na,fr,Bonjour\nb,,Hi\n"),
      schema,
      localeField: "lang",
      defaultLocale: "en-us",
    });

    expect(preview.keys).toEqual([
      { id: "a", locale: "en" },
      { id: "a", locale: "fr" },
      { id: "b", locale: "en-us" },
    ]);
    expect(preview.pushPayload.operations[1].fields).not.toHaveProperty("lang");
  });
});
