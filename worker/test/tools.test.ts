import { describe, expect, it } from "vitest";
import type { GscClient } from "../src/gsc";
import { GscHttpError } from "../src/gsc";
import { TOOLS, TOOLS_BY_NAME, type ToolContext } from "../src/tools";
import { FakeGscClient } from "./fixtures";

function makeContext(overrides: Partial<ToolContext> = {}): {
  ctx: ToolContext;
  fake: FakeGscClient;
} {
  const fake = new FakeGscClient();
  return {
    fake,
    ctx: {
      client: fake as unknown as GscClient,
      dataState: "all",
      allowDestructive: false,
      ...overrides,
    },
  };
}

function call(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool.handler(args, ctx);
}

describe("tool registry", () => {
  it("exposes the same 20 tools the Python server did", () => {
    expect(TOOLS.map((tool) => tool.name)).toEqual([
      "list_properties",
      "add_site",
      "delete_site",
      "get_search_analytics",
      "get_site_details",
      "get_sitemaps",
      "inspect_url_enhanced",
      "batch_url_inspection",
      "check_indexing_issues",
      "get_performance_overview",
      "get_advanced_search_analytics",
      "compare_search_periods",
      "get_search_by_page_query",
      "list_sitemaps_enhanced",
      "get_sitemap_details",
      "submit_sitemap",
      "delete_sitemap",
      "manage_sitemaps",
      "get_creator_info",
      "reauthenticate",
    ]);
  });

  it("gives every tool a description and an object schema", () => {
    for (const tool of TOOLS) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
    }
  });
});

describe("list_properties", () => {
  it("returns the property list as JSON", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.listSites = {
      siteEntry: [
        { siteUrl: "https://example.com/", permissionLevel: "siteOwner" },
        { siteUrl: "sc-domain:example.com" },
      ],
    };

    expect(JSON.parse(await call("list_properties", {}, ctx))).toEqual({
      count: 2,
      properties: [
        { site_url: "https://example.com/", permission_level: "siteOwner" },
        { site_url: "sc-domain:example.com", permission_level: "Unknown" },
      ],
    });
  });

  it("reports an empty account in plain text", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.listSites = {};
    expect(await call("list_properties", {}, ctx)).toBe("No Search Console properties found.");
  });

  it("explains how to configure credentials when the key is missing", async () => {
    const { ctx, fake } = makeContext();
    fake.errors.listSites = new Error("GSC_KEY_JSON is not set. Add the service account JSON key");
    const result = await call("list_properties", {}, ctx);
    expect(result).toContain("wrangler secret put GSC_KEY_JSON");
  });
});

describe("destructive tool guard", () => {
  it("refuses add_site, delete_site and delete_sitemap by default", async () => {
    const { ctx, fake } = makeContext();
    expect(await call("add_site", { site_url: "https://example.com/" }, ctx)).toContain(
      "GSC_ALLOW_DESTRUCTIVE=true",
    );
    expect(await call("delete_site", { site_url: "https://example.com/" }, ctx)).toContain(
      "GSC_ALLOW_DESTRUCTIVE=true",
    );
    expect(
      await call("delete_sitemap", { site_url: "https://example.com/", sitemap_url: "s.xml" }, ctx),
    ).toContain("GSC_ALLOW_DESTRUCTIVE=true");
    expect(fake.calls).toHaveLength(0);
  });

  it("performs the call once destructive tools are enabled", async () => {
    const { ctx, fake } = makeContext({ allowDestructive: true });
    fake.responses.addSite = { permissionLevel: "siteOwner" };

    const result = await call("add_site", { site_url: "https://example.com/" }, ctx);
    expect(result).toContain("has been added to Search Console");
    expect(result).toContain("Permission level: siteOwner");
    expect(fake.calls[0]).toEqual({ method: "addSite", args: ["https://example.com/"] });
  });

  it("maps API status codes onto the documented messages", async () => {
    const { ctx, fake } = makeContext({ allowDestructive: true });

    fake.errors.addSite = new GscHttpError(409, "already exists", "");
    expect(await call("add_site", { site_url: "https://example.com/" }, ctx)).toBe(
      "Site https://example.com/ is already added to Search Console.",
    );

    fake.errors.addSite = new GscHttpError(403, "nope", "quotaExceeded");
    expect(await call("add_site", { site_url: "https://example.com/" }, ctx)).toContain(
      "API quota exceeded",
    );

    fake.errors.deleteSite = new GscHttpError(404, "missing", "");
    expect(await call("delete_site", { site_url: "https://example.com/" }, ctx)).toBe(
      "Site https://example.com/ was not found in Search Console.",
    );
  });
});

describe("get_search_analytics", () => {
  it("builds the query and rounds metrics like the Python server", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.querySearchAnalytics = {
      rows: [{ keys: ["seo tool"], clicks: 10, impressions: 200, ctr: 0.0512345, position: 4.567 }],
    };

    const result = JSON.parse(
      await call(
        "get_search_analytics",
        { site_url: "https://example.com/", days: 7, dimensions: "query,page", row_limit: 5 },
        ctx,
      ),
    );

    const [, request] = fake.calls[0].args as [string, Record<string, unknown>];
    expect(request.dimensions).toEqual(["query", "page"]);
    expect(request.rowLimit).toBe(5);
    expect(request.dataState).toBe("all");

    expect(result.date_range.days).toBe(7);
    expect(result.rows[0]).toEqual({
      query: "seo tool",
      page: null,
      clicks: 10,
      impressions: 200,
      ctr: 0.0512,
      position: 4.6,
    });
  });

  it("clamps row_limit into the 1-500 range", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.querySearchAnalytics = { rows: [{ keys: ["x"] }] };

    await call("get_search_analytics", { site_url: "s", row_limit: 9999 }, ctx);
    expect((fake.calls[0].args[1] as { rowLimit: number }).rowLimit).toBe(500);

    await call("get_search_analytics", { site_url: "s", row_limit: 0 }, ctx);
    expect((fake.calls[1].args[1] as { rowLimit: number }).rowLimit).toBe(1);
  });

  it("honours the final data state", async () => {
    const { ctx, fake } = makeContext({ dataState: "final" });
    fake.responses.querySearchAnalytics = { rows: [{ keys: ["x"] }] };
    await call("get_search_analytics", { site_url: "s" }, ctx);
    expect((fake.calls[0].args[1] as { dataState: string }).dataState).toBe("final");
  });

  it("returns the 404 guidance for an unknown property", async () => {
    const { ctx, fake } = makeContext();
    fake.errors.querySearchAnalytics = new GscHttpError(404, "not found", "");
    const result = await call("get_search_analytics", { site_url: "sc-domain:example.com" }, ctx);
    expect(result).toContain("not found (404)");
    expect(result).toContain("Domain properties require");
  });
});

describe("get_advanced_search_analytics", () => {
  it("applies sorting, pagination and a single filter", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.querySearchAnalytics = {
      rows: [{ keys: ["q"], clicks: 1, impressions: 2, ctr: 0.5, position: 1 }],
    };

    const result = JSON.parse(
      await call(
        "get_advanced_search_analytics",
        {
          site_url: "https://example.com/",
          start_date: "2024-01-01",
          end_date: "2024-01-31",
          sort_by: "impressions",
          sort_direction: "ascending",
          row_limit: 1,
          start_row: 10,
          filter_dimension: "country",
          filter_operator: "equals",
          filter_expression: "usa",
          search_type: "news",
        },
        ctx,
      ),
    );

    const request = fake.calls[0].args[1] as Record<string, unknown>;
    expect(request.orderBy).toEqual([{ metric: "IMPRESSION_COUNT", direction: "ascending" }]);
    expect(request.startRow).toBe(10);
    expect(request.searchType).toBe("NEWS");
    expect(request.dimensionFilterGroups).toEqual([
      { filters: [{ dimension: "country", operator: "equals", expression: "usa" }] },
    ]);

    // A full page implies there may be more rows.
    expect(result.pagination).toEqual({
      start_row: 10,
      row_count: 1,
      has_more: true,
      next_start_row: 11,
    });
  });

  it("prefers the multi-filter JSON over the single-filter arguments", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.querySearchAnalytics = { rows: [{ keys: ["q"] }] };

    await call(
      "get_advanced_search_analytics",
      {
        site_url: "s",
        filter_dimension: "query",
        filter_expression: "ignored",
        filters: JSON.stringify([
          { dimension: "country", operator: "equals", expression: "usa" },
          { dimension: "device", operator: "equals", expression: "MOBILE" },
        ]),
      },
      ctx,
    );

    const request = fake.calls[0].args[1] as {
      dimensionFilterGroups: Array<{ filters: unknown[] }>;
    };
    expect(request.dimensionFilterGroups[0].filters).toHaveLength(2);
  });

  it("rejects malformed filter input before calling the API", async () => {
    const { ctx, fake } = makeContext();

    expect(await call("get_advanced_search_analytics", { site_url: "s", filters: "{" }, ctx)).toContain(
      "Invalid filters JSON",
    );
    expect(
      await call("get_advanced_search_analytics", { site_url: "s", filters: "[]" }, ctx),
    ).toContain("non-empty JSON array");
    expect(
      await call(
        "get_advanced_search_analytics",
        { site_url: "s", filters: JSON.stringify([{ dimension: "country" }]) },
        ctx,
      ),
    ).toContain("must have 'dimension', 'operator', and 'expression'");
    expect(fake.calls).toHaveLength(0);
  });

  it("validates the per-call data_state override", async () => {
    const { ctx, fake } = makeContext();
    const result = await call(
      "get_advanced_search_analytics",
      { site_url: "s", data_state: "fresh" },
      ctx,
    );
    expect(result).toContain("Invalid data_state value 'fresh'");
    expect(fake.calls).toHaveLength(0);
  });

  it("describes the parameters used when nothing matched", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.querySearchAnalytics = { rows: [] };

    const result = await call(
      "get_advanced_search_analytics",
      {
        site_url: "https://example.com/",
        filter_dimension: "query",
        filter_operator: "contains",
        filter_expression: "widget",
      },
      ctx,
    );
    expect(result).toContain("No search analytics data found");
    expect(result).toContain("query contains 'widget'");
  });
});

describe("compare_search_periods", () => {
  it("diffs the two periods and sorts by absolute click change", async () => {
    const { ctx, fake } = makeContext();
    fake.searchAnalyticsQueue = [
      {
        rows: [
          { keys: ["alpha"], clicks: 100, impressions: 1000, ctr: 0.1, position: 5 },
          { keys: ["beta"], clicks: 10, impressions: 100, ctr: 0.1, position: 9 },
        ],
      },
      {
        rows: [
          { keys: ["alpha"], clicks: 50, impressions: 900, ctr: 0.055, position: 6.4 },
          { keys: ["gamma"], clicks: 7, impressions: 70, ctr: 0.1, position: 3 },
        ],
      },
    ];

    const result = JSON.parse(
      await call(
        "compare_search_periods",
        {
          site_url: "https://example.com/",
          period1_start: "2024-01-01",
          period1_end: "2024-01-31",
          period2_start: "2024-02-01",
          period2_end: "2024-02-29",
          limit: 3,
        },
        ctx,
      ),
    );

    expect(result.total_items).toBe(3);
    const [first, second] = result.comparison;

    expect(first.key).toEqual(["alpha"]);
    expect(first.click_diff).toBe(-50);
    expect(first.click_pct).toBe(-50);
    // Lower position is better, so dropping from 5 to 6.4 reads as -1.4.
    expect(first.position_diff).toBe(-1.4);

    expect(second.key).toEqual(["beta"]);
    expect(second.p2_clicks).toBe(0);

    const gamma = result.comparison.find((item: { key: string[] }) => item.key[0] === "gamma");
    // No period-1 baseline means the percentage is undefined, not infinite.
    expect(gamma.click_pct).toBeNull();
  });

  it("says so when both periods are empty", async () => {
    const { ctx, fake } = makeContext();
    fake.searchAnalyticsQueue = [{ rows: [] }, { rows: [] }];
    const result = await call(
      "compare_search_periods",
      {
        site_url: "https://example.com/",
        period1_start: "a",
        period1_end: "b",
        period2_start: "c",
        period2_end: "d",
      },
      ctx,
    );
    expect(result).toBe("No data found for either period for https://example.com/.");
  });
});

describe("get_performance_overview", () => {
  it("combines totals with a date-sorted daily trend", async () => {
    const { ctx, fake } = makeContext();
    fake.searchAnalyticsQueue = [
      { rows: [{ clicks: 500, impressions: 10000, ctr: 0.05, position: 12.34 }] },
      {
        rows: [
          { keys: ["2024-01-02"], clicks: 3, impressions: 30, ctr: 0.1, position: 2 },
          { keys: ["2024-01-01"], clicks: 1, impressions: 10, ctr: 0.1, position: 1 },
        ],
      },
    ];

    const result = JSON.parse(
      await call("get_performance_overview", { site_url: "https://example.com/", days: 14 }, ctx),
    );

    expect(result.totals).toEqual({ clicks: 500, impressions: 10000, ctr: 0.05, position: 12.3 });
    expect(result.daily_trend.map((day: { date: string }) => day.date)).toEqual([
      "2024-01-01",
      "2024-01-02",
    ]);
  });

  it("reports no data when the totals query is empty", async () => {
    const { ctx, fake } = makeContext();
    fake.searchAnalyticsQueue = [{ rows: [] }, { rows: [] }];
    expect(
      await call("get_performance_overview", { site_url: "https://example.com/" }, ctx),
    ).toContain("No performance data available");
  });
});

describe("get_search_by_page_query", () => {
  it("filters on the page and totals the returned rows", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.querySearchAnalytics = {
      rows: [
        { keys: ["a"], clicks: 8, impressions: 100, ctr: 0.08, position: 3 },
        { keys: ["b"], clicks: 2, impressions: 100, ctr: 0.02, position: 7 },
      ],
    };

    const result = JSON.parse(
      await call(
        "get_search_by_page_query",
        { site_url: "https://example.com/", page_url: "https://example.com/post" },
        ctx,
      ),
    );

    const request = fake.calls[0].args[1] as {
      dimensionFilterGroups: Array<{ filters: Array<{ expression: string; operator: string }> }>;
    };
    expect(request.dimensionFilterGroups[0].filters[0]).toEqual({
      dimension: "page",
      operator: "equals",
      expression: "https://example.com/post",
    });

    expect(result.totals).toEqual({ clicks: 10, impressions: 200, avg_ctr: 0.05 });
  });
});

describe("URL inspection tools", () => {
  const inspection = {
    inspectionResult: {
      inspectionResultLink: "https://search.google.com/...",
      indexStatusResult: {
        verdict: "PASS",
        coverageState: "Submitted and indexed",
        lastCrawlTime: "2024-03-05T14:07:09Z",
        pageFetchState: "SUCCESSFUL",
        robotsTxtState: "ALLOWED",
        googleCanonical: "https://example.com/a",
        userCanonical: "https://example.com/a",
        referringUrls: ["1", "2", "3", "4", "5", "6", "7"],
      },
      richResultsResult: {
        verdict: "PASS",
        detectedItems: [{ richResultType: "Breadcrumbs" }],
        richResultsIssues: [{ severity: "WARNING", message: "missing field" }],
      },
    },
  };

  it("flattens a single inspection and caps referring URLs at five", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.inspectUrl = inspection;

    const result = JSON.parse(
      await call(
        "inspect_url_enhanced",
        { site_url: "https://example.com/", page_url: "https://example.com/a" },
        ctx,
      ),
    );

    expect(result.verdict).toBe("PASS");
    expect(result.last_crawled).toBe("2024-03-05 14:07");
    expect(result.referring_urls).toHaveLength(5);
    expect(result.rich_results.detected_types).toEqual(["Breadcrumbs"]);
  });

  it("rejects batches over ten URLs before calling the API", async () => {
    const { ctx, fake } = makeContext();
    const urls = Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`).join("\n");

    expect(await call("batch_url_inspection", { site_url: "s", urls }, ctx)).toContain(
      "Too many URLs provided (11)",
    );
    expect(await call("batch_url_inspection", { site_url: "s", urls: "  \n " }, ctx)).toBe(
      "No URLs provided for inspection.",
    );
    expect(fake.calls).toHaveLength(0);
  });

  it("keeps going when one URL in a batch fails", async () => {
    const { ctx, fake } = makeContext();
    fake.inspectionsByUrl = {
      "https://example.com/a": inspection,
      "https://example.com/b": new Error("boom"),
    };

    const result = JSON.parse(
      await call(
        "batch_url_inspection",
        { site_url: "s", urls: "https://example.com/a\nhttps://example.com/b" },
        ctx,
      ),
    );

    expect(result.count).toBe(2);
    expect(result.results[0].rich_results).toBe("Breadcrumbs");
    expect(result.results[0].last_crawled).toBe("2024-03-05");
    expect(result.results[1].error).toContain("boom");
  });

  it("buckets indexing problems by category", async () => {
    const { ctx, fake } = makeContext();
    fake.inspectionsByUrl = {
      "https://example.com/ok": inspection,
      "https://example.com/blocked": {
        inspectionResult: {
          indexStatusResult: {
            verdict: "FAIL",
            coverageState: "Excluded by robots.txt",
            robotsTxtState: "BLOCKED",
            pageFetchState: "BLOCKED_ROBOTS_TXT",
            googleCanonical: "https://example.com/other",
            userCanonical: "https://example.com/blocked",
          },
        },
      },
    };

    const result = JSON.parse(
      await call(
        "check_indexing_issues",
        { site_url: "s", urls: "https://example.com/ok\nhttps://example.com/blocked" },
        ctx,
      ),
    );

    expect(result.summary).toEqual({
      total_checked: 2,
      indexed: 1,
      not_indexed: 1,
      canonical_issues: 1,
      robots_blocked: 1,
      fetch_issues: 1,
    });
    expect(result.indexed_urls).toEqual(["https://example.com/ok"]);
  });
});

describe("sitemap tools", () => {
  const sitemapList = {
    sitemap: [
      {
        path: "https://example.com/sitemap.xml",
        lastSubmitted: "2024-02-01T10:00:00Z",
        lastDownloaded: "2024-02-02T11:30:00Z",
        isSitemapsIndex: true,
        isPending: false,
        errors: "0",
        warnings: "2",
        contents: [{ type: "web", submitted: "120", indexed: "100" }],
      },
    ],
  };

  it("summarises sitemap status", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.listSitemaps = sitemapList;

    const result = JSON.parse(await call("get_sitemaps", { site_url: "https://example.com/" }, ctx));
    expect(result.sitemaps[0]).toEqual({
      path: "https://example.com/sitemap.xml",
      last_downloaded: "2024-02-02 11:30",
      status: "Has warnings",
      indexed_urls: "120",
      errors: 0,
      warnings: 2,
    });
  });

  it("adds submission details in the enhanced listing", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.listSitemaps = sitemapList;

    const result = JSON.parse(
      await call("list_sitemaps_enhanced", { site_url: "https://example.com/" }, ctx),
    );
    expect(result.pending_count).toBe(0);
    expect(result.sitemaps[0].type).toBe("Index");
    expect(result.sitemaps[0].last_submitted).toBe("2024-02-01 10:00");
  });

  it("reports the content breakdown for one sitemap", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.getSitemap = sitemapList.sitemap[0];

    const result = JSON.parse(
      await call(
        "get_sitemap_details",
        { site_url: "https://example.com/", sitemap_url: "https://example.com/sitemap.xml" },
        ctx,
      ),
    );
    expect(result.status).toBe("processed");
    expect(result.content_breakdown).toEqual([{ type: "WEB", submitted: "120", indexed: "100" }]);
  });

  it("confirms a submission and still succeeds if the follow-up read fails", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.getSitemap = { lastSubmitted: "2024-02-01T10:00:00Z", isPending: true };

    const ok = await call(
      "submit_sitemap",
      { site_url: "s", sitemap_url: "https://example.com/sitemap.xml" },
      ctx,
    );
    expect(ok).toContain("Submission time: 2024-02-01 10:00");
    expect(ok).toContain("Status: Pending processing");

    fake.errors.getSitemap = new Error("temporary");
    const degraded = await call(
      "submit_sitemap",
      { site_url: "s", sitemap_url: "https://example.com/sitemap.xml" },
      ctx,
    );
    expect(degraded).toContain("Google will queue it for processing.");
  });

  it("does not delete a sitemap that is not there", async () => {
    const { ctx, fake } = makeContext({ allowDestructive: true });
    fake.errors.getSitemap = new GscHttpError(404, "not found", "");

    const result = await call(
      "delete_sitemap",
      { site_url: "s", sitemap_url: "https://example.com/gone.xml" },
      ctx,
    );
    expect(result).toContain("Sitemap not found");
    expect(fake.calls.some((c) => c.method === "deleteSitemap")).toBe(false);
  });

  it("routes manage_sitemaps to the right underlying tool", async () => {
    const { ctx, fake } = makeContext();
    fake.responses.listSitemaps = sitemapList;

    const listed = JSON.parse(
      await call("manage_sitemaps", { site_url: "https://example.com/", action: "LIST " }, ctx),
    );
    expect(listed.count).toBe(1);

    expect(await call("manage_sitemaps", { site_url: "s", action: "details" }, ctx)).toBe(
      "The details action requires a sitemap_url parameter.",
    );
    expect(await call("manage_sitemaps", { site_url: "s", action: "explode" }, ctx)).toContain(
      "Invalid action: explode",
    );
  });
});

describe("informational tools", () => {
  it("returns creator info without touching the API", async () => {
    const { ctx, fake } = makeContext();
    expect(await call("get_creator_info", {}, ctx)).toContain("Amin Foroutan");
    expect(fake.calls).toHaveLength(0);
  });

  it("explains service-account rotation instead of an OAuth flow", async () => {
    const { ctx } = makeContext();
    const result = await call("reauthenticate", {}, ctx);
    expect(result).toContain("wrangler secret put GSC_KEY_JSON");
    expect(result).toContain("no browser OAuth flow");
  });
});
