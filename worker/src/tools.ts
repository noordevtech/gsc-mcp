/**
 * The MCP tool surface, ported one-to-one from gsc_server.py.
 *
 * Every tool returns a string: JSON for structured results, plain text for
 * errors and guidance — the same contract the Python server had.
 */

import {
  GscClient,
  GscHttpError,
  type SearchAnalyticsFilter,
  type SearchAnalyticsRequest,
  type SearchAnalyticsRow,
} from "./gsc";
import {
  clamp,
  daysAgoIso,
  errorMessage,
  formatDate,
  formatDateTime,
  round,
  siteNotFoundError,
  splitLines,
  todayIso,
  toInt,
} from "./helpers";

export interface ToolContext {
  client: GscClient;
  /** "all" (matches the GSC dashboard) or "final" (confirmed data, 2-3 day lag). */
  dataState: string;
  allowDestructive: boolean;
}

type JsonSchema = {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
};

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
}

// --- argument coercion ------------------------------------------------------

function str(args: Record<string, unknown>, key: string, fallback = ""): string {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function optionalStr(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (value === undefined || value === null || value === "") return null;
  return String(value);
}

function int(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  return Number.isNaN(parsed) ? fallback : Math.trunc(parsed);
}

function splitDimensions(raw: string): string[] {
  return raw.split(",").map((d) => d.trim());
}

/** True when the failure is a 404 from the API — the Python code tested `"404" in str(e)`. */
function isNotFound(error: unknown): boolean {
  if (error instanceof GscHttpError) return error.status === 404;
  return errorMessage(error).includes("404");
}

/** Credentials problems get the setup instructions rather than a raw stack message. */
function isCredentialError(error: unknown): boolean {
  const message = errorMessage(error);
  return message.startsWith("GSC_KEY_JSON") || message.includes("service account credentials");
}

const CREDENTIALS_HELP =
  "Error: Service account credentials are not configured.\n\n" +
  "To access Google Search Console from this Worker:\n" +
  "1. Create a service account in Google Cloud Console and enable the Search Console API\n" +
  "2. Download the JSON key file\n" +
  "3. Store it as a Worker secret: `wrangler secret put GSC_KEY_JSON` (paste the whole file)\n" +
  "4. Share your GSC properties with the service account email";

/** Maps a mutation failure onto the status-specific messages the Python tools returned. */
function describeMutationError(error: unknown, siteUrl: string, verb: "adding" | "removing"): string {
  if (!(error instanceof GscHttpError)) {
    return `Error ${verb} site: ${errorMessage(error)}`;
  }
  const { status, apiMessage, reason } = error;
  if (verb === "adding" && status === 409) {
    return `Site ${siteUrl} is already added to Search Console.`;
  }
  if (verb === "removing" && status === 404) {
    return `Site ${siteUrl} was not found in Search Console.`;
  }
  if (status === 403) {
    if (reason === "forbidden") {
      return verb === "adding"
        ? "Error: You don't have permission to add this site. Please verify ownership first."
        : "Error: You don't have permission to remove this site.";
    }
    if (reason === "quotaExceeded") return "Error: API quota exceeded. Please try again later.";
    return `Error: Permission denied. ${apiMessage}`;
  }
  if (status === 400) {
    if (reason === "invalidParameter") {
      return "Error: Invalid site URL format. Please check the URL format and try again.";
    }
    return `Error: Bad request. ${apiMessage}`;
  }
  if (status === 401) return "Error: Unauthorized. Please check your credentials.";
  if (status === 429) return "Error: Too many requests. Please try again later.";
  if (status === 500) {
    return "Error: Internal server error from Google Search Console API. Please try again later.";
  }
  if (status === 503) {
    return "Error: Service unavailable. Google Search Console API is currently down. Please try again later.";
  }
  const noun = verb === "adding" ? "adding site" : "removing site";
  return `Error ${noun} (HTTP ${status}): ${apiMessage}`;
}

/** Normalises an API row into the {dimension..., clicks, impressions, ctr, position} shape. */
function toMetricRow(row: SearchAnalyticsRow, dimensions: string[]): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  const keys = row.keys ?? [];
  dimensions.forEach((dimension, index) => {
    entry[dimension] = index < keys.length ? keys[index] : null;
  });
  entry.clicks = row.clicks ?? 0;
  entry.impressions = row.impressions ?? 0;
  entry.ctr = round(row.ctr ?? 0, 4);
  entry.position = round(row.position ?? 0, 1);
  return entry;
}

// --- shared schema fragments ------------------------------------------------

const SITE_URL_DESCRIPTION =
  'Exact GSC property URL from list_properties (e.g. "https://example.com/" or ' +
  '"sc-domain:example.com"). Domain properties cover all subdomains — use the ' +
  "domain property as site_url and filter by page to analyze a specific subdomain.";

const siteUrlProperty = { type: "string", description: SITE_URL_DESCRIPTION } as const;

const ROW_LIMIT_DESCRIPTION =
  "Number of rows to return (default: 20, max: 500). Use 5-20 for quick overviews, " +
  "50-200 for deeper analysis, up to 500 for comprehensive reports. For bulk exports " +
  "beyond 500 rows, use get_advanced_search_analytics which supports pagination.";

// --- tools ------------------------------------------------------------------

const listProperties: ToolDefinition = {
  name: "list_properties",
  description: "Retrieves and returns the user's Search Console properties.",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, ctx) {
    try {
      const siteList = await ctx.client.listSites();
      const sites = siteList.siteEntry ?? [];
      if (sites.length === 0) return "No Search Console properties found.";

      return JSON.stringify({
        count: sites.length,
        properties: sites.map((site) => ({
          site_url: site.siteUrl ?? "Unknown",
          permission_level: site.permissionLevel ?? "Unknown",
        })),
      });
    } catch (error) {
      if (isCredentialError(error)) return CREDENTIALS_HELP;
      return `Error retrieving properties: ${errorMessage(error)}`;
    }
  },
};

const addSite: ToolDefinition = {
  name: "add_site",
  description: "Add a site to your Search Console properties.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: {
        type: "string",
        description:
          "The URL of the site to add (must be exact match e.g. https://example.com, or " +
          "https://www.example.com, or https://subdomain.example.com/path/, for domain " +
          "properties use format: sc-domain:example.com)",
      },
    },
    required: ["site_url"],
  },
  async handler(args, ctx) {
    if (!ctx.allowDestructive) {
      return (
        "Safety: add_site is a destructive operation that modifies your GSC account. " +
        "Set GSC_ALLOW_DESTRUCTIVE=true in your environment to enable add/delete tools."
      );
    }
    const siteUrl = str(args, "site_url");
    try {
      const response = await ctx.client.addSite(siteUrl);
      const lines = [`Site ${siteUrl} has been added to Search Console.`];
      if (response.permissionLevel) {
        lines.push(`Permission level: ${response.permissionLevel}`);
      }
      return lines.join("\n");
    } catch (error) {
      return describeMutationError(error, siteUrl, "adding");
    }
  },
};

const deleteSite: ToolDefinition = {
  name: "delete_site",
  description: "Remove a site from your Search Console properties.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: {
        type: "string",
        description:
          "The URL of the site to remove (must be exact match e.g. https://example.com, or " +
          "https://www.example.com, or https://subdomain.example.com/path/, for domain " +
          "properties use format: sc-domain:example.com)",
      },
    },
    required: ["site_url"],
  },
  async handler(args, ctx) {
    if (!ctx.allowDestructive) {
      return (
        "Safety: delete_site permanently removes a property from your GSC account. " +
        "Set GSC_ALLOW_DESTRUCTIVE=true in your environment to enable add/delete tools."
      );
    }
    const siteUrl = str(args, "site_url");
    try {
      await ctx.client.deleteSite(siteUrl);
      return `Site ${siteUrl} has been removed from Search Console.`;
    } catch (error) {
      return describeMutationError(error, siteUrl, "removing");
    }
  },
};

const getSearchAnalytics: ToolDefinition = {
  name: "get_search_analytics",
  description: "Get search analytics data for a specific property.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      days: { type: "integer", description: "Number of days to look back (default: 28)" },
      dimensions: {
        type: "string",
        description:
          "Dimensions to group by (default: query). Options: query, page, device, country, date. " +
          'You can provide multiple dimensions separated by comma (e.g., "query,page")',
      },
      row_limit: { type: "integer", description: ROW_LIMIT_DESCRIPTION },
    },
    required: ["site_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    const days = int(args, "days", 28);
    const dimensions = splitDimensions(str(args, "dimensions", "query"));
    const rowLimit = int(args, "row_limit", 20);

    try {
      const endDate = todayIso();
      const startDate = daysAgoIso(days);

      const response = await ctx.client.querySearchAnalytics(siteUrl, {
        startDate,
        endDate,
        dimensions,
        rowLimit: clamp(rowLimit, 1, 500),
        dataState: ctx.dataState,
      });

      const rows = response.rows ?? [];
      if (rows.length === 0) {
        return `No search analytics data found for ${siteUrl} in the last ${days} days.`;
      }

      return JSON.stringify({
        site_url: siteUrl,
        date_range: { start: startDate, end: endDate, days },
        dimensions,
        row_count: rows.length,
        rows: rows.map((row) => toMetricRow(row, dimensions)),
      });
    } catch (error) {
      if (isNotFound(error)) return siteNotFoundError(siteUrl);
      return `Error retrieving search analytics: ${errorMessage(error)}`;
    }
  },
};

const getSiteDetails: ToolDefinition = {
  name: "get_site_details",
  description: "Get detailed information about a specific Search Console property.",
  inputSchema: {
    type: "object",
    properties: { site_url: siteUrlProperty },
    required: ["site_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    try {
      const siteInfo = await ctx.client.getSite(siteUrl);
      const result: Record<string, unknown> = {
        site_url: siteUrl,
        permission_level: siteInfo.permissionLevel ?? "Unknown",
      };

      if (siteInfo.siteVerificationInfo) {
        result.verification = {
          state: siteInfo.siteVerificationInfo.verificationState ?? "Unknown",
          verified_user: siteInfo.siteVerificationInfo.verifiedUser ?? null,
          method: siteInfo.siteVerificationInfo.verificationMethod ?? null,
        };
      }
      if (siteInfo.ownershipInfo) {
        result.ownership = {
          owner: siteInfo.ownershipInfo.owner ?? "Unknown",
          verification_method: siteInfo.ownershipInfo.verificationMethod ?? null,
        };
      }
      return JSON.stringify(result);
    } catch (error) {
      return `Error retrieving site details: ${errorMessage(error)}`;
    }
  },
};

const getSitemaps: ToolDefinition = {
  name: "get_sitemaps",
  description: "List all sitemaps for a specific Search Console property.",
  inputSchema: {
    type: "object",
    properties: { site_url: siteUrlProperty },
    required: ["site_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    try {
      const response = await ctx.client.listSitemaps(siteUrl);
      const sitemaps = response.sitemap ?? [];
      if (sitemaps.length === 0) return `No sitemaps found for ${siteUrl}.`;

      const sitemapList = sitemaps.map((sitemap) => {
        const errors = toInt(sitemap.errors);
        const warnings = toInt(sitemap.warnings);
        let status = "Valid";
        if (errors > 0) status = "Has errors";
        else if (warnings > 0) status = "Has warnings";

        const webContent = sitemap.contents?.find((content) => content.type === "web");
        return {
          path: sitemap.path ?? "Unknown",
          last_downloaded: formatDateTime(sitemap.lastDownloaded),
          status,
          indexed_urls: webContent?.submitted ?? null,
          errors,
          warnings,
        };
      });

      return JSON.stringify({
        site_url: siteUrl,
        count: sitemapList.length,
        sitemaps: sitemapList,
      });
    } catch (error) {
      if (isNotFound(error)) return siteNotFoundError(siteUrl);
      return `Error retrieving sitemaps: ${errorMessage(error)}`;
    }
  },
};

const inspectUrlEnhanced: ToolDefinition = {
  name: "inspect_url_enhanced",
  description: "Enhanced URL inspection to check indexing status and rich results in Google.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      page_url: { type: "string", description: "The specific URL to inspect" },
    },
    required: ["site_url", "page_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    const pageUrl = str(args, "page_url");
    try {
      const response = await ctx.client.inspectUrl(siteUrl, pageUrl);
      const inspection = response.inspectionResult;
      if (!inspection) return `No inspection data found for ${pageUrl}.`;

      const indexStatus = inspection.indexStatusResult ?? {};
      const lastCrawled = indexStatus.lastCrawlTime
        ? formatDateTime(indexStatus.lastCrawlTime)
        : null;

      let richResults: Record<string, unknown> | null = null;
      if (inspection.richResultsResult) {
        const rich = inspection.richResultsResult;
        richResults = {
          verdict: rich.verdict ?? "UNKNOWN",
          detected_types: (rich.detectedItems ?? []).map(
            (item) => item.richResultType ?? "Unknown",
          ),
          issues: (rich.richResultsIssues ?? []).map((issue) => ({
            severity: issue.severity ?? null,
            message: issue.message ?? null,
          })),
        };
      }

      return JSON.stringify({
        page_url: pageUrl,
        site_url: siteUrl,
        inspection_result_link: inspection.inspectionResultLink ?? null,
        verdict: indexStatus.verdict ?? "UNKNOWN",
        coverage_state: indexStatus.coverageState ?? null,
        last_crawled: lastCrawled,
        page_fetch_state: indexStatus.pageFetchState ?? null,
        robots_txt_state: indexStatus.robotsTxtState ?? null,
        indexing_state: indexStatus.indexingState ?? null,
        google_canonical: indexStatus.googleCanonical ?? null,
        user_canonical: indexStatus.userCanonical ?? null,
        crawled_as: indexStatus.crawledAs ?? null,
        referring_urls: (indexStatus.referringUrls ?? []).slice(0, 5),
        rich_results: richResults,
      });
    } catch (error) {
      if (isNotFound(error)) return siteNotFoundError(siteUrl);
      return `Error inspecting URL: ${errorMessage(error)}`;
    }
  },
};

const batchUrlInspection: ToolDefinition = {
  name: "batch_url_inspection",
  description: "Inspect multiple URLs in batch (within API limits).",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      urls: { type: "string", description: "List of URLs to inspect, one per line" },
    },
    required: ["site_url", "urls"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    try {
      const urlList = splitLines(str(args, "urls"));
      if (urlList.length === 0) return "No URLs provided for inspection.";
      if (urlList.length > 10) {
        return (
          `Too many URLs provided (${urlList.length}). ` +
          "Please limit to 10 URLs per batch to avoid API quota issues."
        );
      }

      const results: unknown[] = [];
      for (const pageUrl of urlList) {
        try {
          const response = await ctx.client.inspectUrl(siteUrl, pageUrl);
          const inspection = response.inspectionResult;
          if (!inspection) {
            results.push(`${pageUrl}: No inspection data found`);
            continue;
          }

          const indexStatus = inspection.indexStatusResult ?? {};
          const lastCrawl = indexStatus.lastCrawlTime
            ? formatDate(indexStatus.lastCrawlTime)
            : "Never";

          let richResults = "None";
          const rich = inspection.richResultsResult;
          if (rich && rich.verdict === "PASS" && rich.detectedItems?.length) {
            richResults = rich.detectedItems
              .map((item) => item.richResultType ?? "Unknown")
              .join(", ");
          }

          results.push({
            url: pageUrl,
            verdict: indexStatus.verdict ?? "UNKNOWN",
            coverage_state: indexStatus.coverageState ?? "Unknown",
            last_crawled: lastCrawl,
            rich_results: richResults,
          });
        } catch (error) {
          results.push({ url: pageUrl, error: errorMessage(error) });
        }
      }

      return JSON.stringify({ site_url: siteUrl, count: results.length, results });
    } catch (error) {
      return `Error performing batch inspection: ${errorMessage(error)}`;
    }
  },
};

const checkIndexingIssues: ToolDefinition = {
  name: "check_indexing_issues",
  description: "Check for specific indexing issues across multiple URLs.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      urls: { type: "string", description: "List of URLs to check, one per line" },
    },
    required: ["site_url", "urls"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    try {
      const urlList = splitLines(str(args, "urls"));
      if (urlList.length === 0) return "No URLs provided for inspection.";
      if (urlList.length > 10) {
        return (
          `Too many URLs provided (${urlList.length}). ` +
          "Please limit to 10 URLs per batch to avoid API quota issues."
        );
      }

      const notIndexed: string[] = [];
      const canonicalIssues: string[] = [];
      const robotsBlocked: string[] = [];
      const fetchIssues: string[] = [];
      const indexed: string[] = [];

      for (const pageUrl of urlList) {
        try {
          const response = await ctx.client.inspectUrl(siteUrl, pageUrl);
          const inspection = response.inspectionResult;
          if (!inspection) {
            notIndexed.push(`${pageUrl} - No inspection data found`);
            continue;
          }

          const indexStatus = inspection.indexStatusResult ?? {};
          const verdict = indexStatus.verdict ?? "UNKNOWN";
          const coverage = indexStatus.coverageState ?? "Unknown";
          const coverageLower = coverage.toLowerCase();

          if (
            verdict !== "PASS" ||
            coverageLower.includes("not indexed") ||
            coverageLower.includes("excluded")
          ) {
            notIndexed.push(`${pageUrl} - ${coverage}`);
          } else {
            indexed.push(pageUrl);
          }

          const googleCanonical = indexStatus.googleCanonical ?? "";
          const userCanonical = indexStatus.userCanonical ?? "";
          if (googleCanonical && userCanonical && googleCanonical !== userCanonical) {
            canonicalIssues.push(
              `${pageUrl} - Google chose: ${googleCanonical} instead of user-declared: ${userCanonical}`,
            );
          }

          if (indexStatus.robotsTxtState === "BLOCKED") robotsBlocked.push(pageUrl);

          const fetchState = indexStatus.pageFetchState ?? "";
          if (fetchState !== "SUCCESSFUL") fetchIssues.push(`${pageUrl} - ${fetchState}`);
        } catch (error) {
          notIndexed.push(`${pageUrl} - Error: ${errorMessage(error)}`);
        }
      }

      return JSON.stringify({
        site_url: siteUrl,
        summary: {
          total_checked: urlList.length,
          indexed: indexed.length,
          not_indexed: notIndexed.length,
          canonical_issues: canonicalIssues.length,
          robots_blocked: robotsBlocked.length,
          fetch_issues: fetchIssues.length,
        },
        issues: {
          not_indexed: notIndexed,
          canonical_issues: canonicalIssues,
          robots_blocked: robotsBlocked,
          fetch_issues: fetchIssues,
        },
        indexed_urls: indexed,
      });
    } catch (error) {
      return `Error checking indexing issues: ${errorMessage(error)}`;
    }
  },
};

const getPerformanceOverview: ToolDefinition = {
  name: "get_performance_overview",
  description: "Get a performance overview for a specific property.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      days: { type: "integer", description: "Number of days to look back (default: 28)" },
    },
    required: ["site_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    const days = int(args, "days", 28);
    try {
      const endDate = todayIso();
      const startDate = daysAgoIso(days);

      const [totalResponse, dateResponse] = await Promise.all([
        ctx.client.querySearchAnalytics(siteUrl, {
          startDate,
          endDate,
          dimensions: [],
          rowLimit: 1,
          dataState: ctx.dataState,
        }),
        ctx.client.querySearchAnalytics(siteUrl, {
          startDate,
          endDate,
          dimensions: ["date"],
          rowLimit: days,
          dataState: ctx.dataState,
        }),
      ]);

      const totalsRow = totalResponse.rows?.[0];
      if (!totalsRow) {
        return `No performance data available for ${siteUrl} in the last ${days} days.`;
      }

      const dailyTrend = [...(dateResponse.rows ?? [])]
        .sort((a, b) => String(a.keys?.[0] ?? "").localeCompare(String(b.keys?.[0] ?? "")))
        .map((row) => ({
          date: row.keys?.[0] ?? null,
          clicks: row.clicks ?? 0,
          impressions: row.impressions ?? 0,
          ctr: round(row.ctr ?? 0, 4),
          position: round(row.position ?? 0, 1),
        }));

      return JSON.stringify({
        site_url: siteUrl,
        date_range: { start: startDate, end: endDate, days },
        totals: {
          clicks: totalsRow.clicks ?? 0,
          impressions: totalsRow.impressions ?? 0,
          ctr: round(totalsRow.ctr ?? 0, 4),
          position: round(totalsRow.position ?? 0, 1),
        },
        daily_trend: dailyTrend,
      });
    } catch (error) {
      if (isNotFound(error)) return siteNotFoundError(siteUrl);
      return `Error retrieving performance overview: ${errorMessage(error)}`;
    }
  },
};

const getAdvancedSearchAnalytics: ToolDefinition = {
  name: "get_advanced_search_analytics",
  description: "Get advanced search analytics data with sorting, filtering, and pagination.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      start_date: {
        type: "string",
        description: "Start date in YYYY-MM-DD format (defaults to 28 days ago)",
      },
      end_date: {
        type: "string",
        description: "End date in YYYY-MM-DD format (defaults to today)",
      },
      dimensions: {
        type: "string",
        description: 'Dimensions to group by, comma-separated (e.g., "query,page,device")',
      },
      search_type: {
        type: "string",
        description: "Type of search results (WEB, IMAGE, VIDEO, NEWS, DISCOVER)",
      },
      row_limit: { type: "integer", description: "Maximum number of rows to return (max 25000)" },
      start_row: { type: "integer", description: "Starting row for pagination" },
      sort_by: {
        type: "string",
        description: "Metric to sort by (clicks, impressions, ctr, position)",
      },
      sort_direction: { type: "string", description: "Sort direction (ascending or descending)" },
      filter_dimension: {
        type: "string",
        description:
          "Single filter dimension (query, page, country, device). Use 'filters' instead for multiple filters.",
      },
      filter_operator: {
        type: "string",
        description: "Single filter operator (contains, equals, notContains, notEquals)",
      },
      filter_expression: { type: "string", description: "Single filter expression value" },
      filters: {
        type: "string",
        description:
          "JSON array of filter objects for AND logic across multiple dimensions. Overrides " +
          "filter_dimension/filter_operator/filter_expression when provided. Each object must " +
          "have 'dimension', 'operator', and 'expression' keys. Valid dimensions: query, page, " +
          "country, device. Valid operators: contains, equals, notContains, notEquals. " +
          'Example: [{"dimension":"country","operator":"equals","expression":"usa"}]',
      },
      data_state: {
        type: "string",
        description:
          'Data freshness — "all" (default, matches GSC dashboard) or "final" (confirmed data only, 2-3 day lag)',
      },
    },
    required: ["site_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    try {
      const endDate = optionalStr(args, "end_date") ?? todayIso();
      const startDate = optionalStr(args, "start_date") ?? daysAgoIso(28);
      const rawDataState = optionalStr(args, "data_state");

      const resolvedDataState = (rawDataState ?? ctx.dataState).toLowerCase().trim();
      if (resolvedDataState !== "all" && resolvedDataState !== "final") {
        return (
          `Invalid data_state value '${rawDataState}'. ` +
          "Accepted values are 'all' (matches GSC dashboard) or 'final' (2-3 day lag)."
        );
      }

      const dimensionsRaw = str(args, "dimensions", "query");
      const dimensions = splitDimensions(dimensionsRaw);
      const searchType = str(args, "search_type", "WEB");
      const requestedRowLimit = int(args, "row_limit", 1000);
      const rowLimit = Math.min(requestedRowLimit, 25000);
      const startRow = int(args, "start_row", 0);
      const sortBy = str(args, "sort_by", "clicks");
      const sortDirection = str(args, "sort_direction", "descending");

      const request: SearchAnalyticsRequest = {
        startDate,
        endDate,
        dimensions,
        rowLimit,
        startRow,
        searchType: searchType.toUpperCase(),
        dataState: resolvedDataState,
      };

      const metricMap: Record<string, string> = {
        clicks: "CLICK_COUNT",
        impressions: "IMPRESSION_COUNT",
        ctr: "CTR",
        position: "POSITION",
      };
      if (sortBy && metricMap[sortBy]) {
        request.orderBy = [
          { metric: metricMap[sortBy], direction: sortDirection.toLowerCase() },
        ];
      }

      let activeFilters: SearchAnalyticsFilter[] = [];
      const filtersJson = optionalStr(args, "filters");
      const filterDimension = optionalStr(args, "filter_dimension");
      const filterExpression = optionalStr(args, "filter_expression");

      if (filtersJson) {
        let filterList: unknown;
        try {
          filterList = JSON.parse(filtersJson);
        } catch {
          return "Invalid filters JSON. Please provide a valid JSON array of filter objects.";
        }
        if (!Array.isArray(filterList) || filterList.length === 0) {
          return "Invalid filters value. Expected a non-empty JSON array of filter objects.";
        }
        for (const filter of filterList) {
          const candidate = filter as Record<string, unknown>;
          if (
            !candidate ||
            typeof candidate !== "object" ||
            !("dimension" in candidate) ||
            !("operator" in candidate) ||
            !("expression" in candidate)
          ) {
            return (
              "Each filter object must have 'dimension', 'operator', and 'expression' keys. " +
              `Invalid filter: ${JSON.stringify(filter)}`
            );
          }
        }
        activeFilters = filterList as SearchAnalyticsFilter[];
        request.dimensionFilterGroups = [{ filters: activeFilters }];
      } else if (filterDimension && filterExpression) {
        activeFilters = [
          {
            dimension: filterDimension,
            operator: str(args, "filter_operator", "contains"),
            expression: filterExpression,
          },
        ];
        request.dimensionFilterGroups = [{ filters: activeFilters }];
      }

      const response = await ctx.client.querySearchAnalytics(siteUrl, request);
      const rawRows = response.rows ?? [];

      if (rawRows.length === 0) {
        let message =
          `No search analytics data found for ${siteUrl} with the specified parameters.\n\n` +
          "Parameters used:\n" +
          `- Date range: ${startDate} to ${endDate}\n` +
          `- Dimensions: ${dimensionsRaw}\n` +
          `- Search type: ${searchType}\n`;
        if (activeFilters.length > 0) {
          message += "- Filters:\n";
          for (const filter of activeFilters) {
            message += `    ${filter.dimension} ${filter.operator} '${filter.expression}'\n`;
          }
        } else {
          message += "- No filter applied\n";
        }
        return message;
      }

      const rows = rawRows.map((row) => toMetricRow(row, dimensions));
      const hasMore = rawRows.length === rowLimit;

      return JSON.stringify({
        site_url: siteUrl,
        date_range: { start: startDate, end: endDate },
        search_type: searchType,
        dimensions,
        filters_applied: activeFilters,
        pagination: {
          start_row: startRow,
          row_count: rows.length,
          has_more: hasMore,
          next_start_row: hasMore ? startRow + rowLimit : null,
        },
        rows,
      });
    } catch (error) {
      if (isNotFound(error)) return siteNotFoundError(siteUrl);
      return `Error retrieving advanced search analytics: ${errorMessage(error)}`;
    }
  },
};

const compareSearchPeriods: ToolDefinition = {
  name: "compare_search_periods",
  description: "Compare search analytics data between two time periods.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      period1_start: { type: "string", description: "Start date for period 1 (YYYY-MM-DD)" },
      period1_end: { type: "string", description: "End date for period 1 (YYYY-MM-DD)" },
      period2_start: { type: "string", description: "Start date for period 2 (YYYY-MM-DD)" },
      period2_end: { type: "string", description: "End date for period 2 (YYYY-MM-DD)" },
      dimensions: { type: "string", description: "Dimensions to group by (default: query)" },
      limit: { type: "integer", description: "Number of top results to compare (default: 10)" },
    },
    required: ["site_url", "period1_start", "period1_end", "period2_start", "period2_end"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    const period1Start = str(args, "period1_start");
    const period1End = str(args, "period1_end");
    const period2Start = str(args, "period2_start");
    const period2End = str(args, "period2_end");
    const dimensions = splitDimensions(str(args, "dimensions", "query"));
    const limit = int(args, "limit", 10);

    try {
      const [period1Response, period2Response] = await Promise.all([
        ctx.client.querySearchAnalytics(siteUrl, {
          startDate: period1Start,
          endDate: period1End,
          dimensions,
          rowLimit: 1000,
          dataState: ctx.dataState,
        }),
        ctx.client.querySearchAnalytics(siteUrl, {
          startDate: period2Start,
          endDate: period2End,
          dimensions,
          rowLimit: 1000,
          dataState: ctx.dataState,
        }),
      ]);

      const period1Rows = period1Response.rows ?? [];
      const period2Rows = period2Response.rows ?? [];
      if (period1Rows.length === 0 && period2Rows.length === 0) {
        return `No data found for either period for ${siteUrl}.`;
      }

      const index = (rows: SearchAnalyticsRow[]) => {
        const map = new Map<string, SearchAnalyticsRow>();
        for (const row of rows) map.set(JSON.stringify(row.keys ?? []), row);
        return map;
      };
      const period1Data = index(period1Rows);
      const period2Data = index(period2Rows);

      const empty: SearchAnalyticsRow = { clicks: 0, impressions: 0, ctr: 0, position: 0 };
      const allKeys = new Set([...period1Data.keys(), ...period2Data.keys()]);

      const comparison = [...allKeys].map((key) => {
        const p1 = period1Data.get(key) ?? empty;
        const p2 = period2Data.get(key) ?? empty;

        const p1Clicks = p1.clicks ?? 0;
        const p2Clicks = p2.clicks ?? 0;
        const p1Impressions = p1.impressions ?? 0;
        const p2Impressions = p2.impressions ?? 0;
        const clickDiff = p2Clicks - p1Clicks;
        const impDiff = p2Impressions - p1Impressions;

        return {
          key: JSON.parse(key) as string[],
          p1_clicks: p1Clicks,
          p2_clicks: p2Clicks,
          click_diff: clickDiff,
          // Percentages are undefined when the baseline is zero — reported as null.
          click_pct: p1Clicks > 0 ? (clickDiff / p1Clicks) * 100 : null,
          p1_impressions: p1Impressions,
          p2_impressions: p2Impressions,
          imp_diff: impDiff,
          imp_pct: p1Impressions > 0 ? (impDiff / p1Impressions) * 100 : null,
          p1_ctr: p1.ctr ?? 0,
          p2_ctr: p2.ctr ?? 0,
          ctr_diff: (p2.ctr ?? 0) - (p1.ctr ?? 0),
          p1_position: p1.position ?? 0,
          p2_position: p2.position ?? 0,
          // Lower position is better, so period1 - period2 reads as an improvement.
          pos_diff: (p1.position ?? 0) - (p2.position ?? 0),
        };
      });

      comparison.sort((a, b) => Math.abs(b.click_diff) - Math.abs(a.click_diff));

      const serialisable = comparison.slice(0, limit).map((item) => ({
        key: item.key,
        p1_clicks: item.p1_clicks,
        p2_clicks: item.p2_clicks,
        click_diff: item.click_diff,
        click_pct: item.click_pct === null ? null : round(item.click_pct, 1),
        p1_impressions: item.p1_impressions,
        p2_impressions: item.p2_impressions,
        imp_diff: item.imp_diff,
        imp_pct: item.imp_pct === null ? null : round(item.imp_pct, 1),
        p1_ctr: round(item.p1_ctr, 4),
        p2_ctr: round(item.p2_ctr, 4),
        ctr_diff: round(item.ctr_diff, 4),
        p1_position: round(item.p1_position, 1),
        p2_position: round(item.p2_position, 1),
        position_diff: round(item.pos_diff, 1),
      }));

      return JSON.stringify({
        site_url: siteUrl,
        period1: { start: period1Start, end: period1End },
        period2: { start: period2Start, end: period2End },
        dimensions,
        total_items: comparison.length,
        showing: serialisable.length,
        comparison: serialisable,
      });
    } catch (error) {
      if (isNotFound(error)) return siteNotFoundError(siteUrl);
      return `Error comparing search periods: ${errorMessage(error)}`;
    }
  },
};

const getSearchByPageQuery: ToolDefinition = {
  name: "get_search_by_page_query",
  description: "Get search analytics data for a specific page, broken down by query.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      page_url: { type: "string", description: "The specific page URL to analyze" },
      days: { type: "integer", description: "Number of days to look back (default: 28)" },
      row_limit: { type: "integer", description: ROW_LIMIT_DESCRIPTION },
    },
    required: ["site_url", "page_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    const pageUrl = str(args, "page_url");
    const days = int(args, "days", 28);
    const rowLimit = int(args, "row_limit", 20);

    try {
      const endDate = todayIso();
      const startDate = daysAgoIso(days);

      const response = await ctx.client.querySearchAnalytics(siteUrl, {
        startDate,
        endDate,
        dimensions: ["query"],
        dimensionFilterGroups: [
          { filters: [{ dimension: "page", operator: "equals", expression: pageUrl }] },
        ],
        rowLimit: clamp(rowLimit, 1, 500),
        orderBy: [{ metric: "CLICK_COUNT", direction: "descending" }],
        dataState: ctx.dataState,
      });

      const rawRows = response.rows ?? [];
      if (rawRows.length === 0) {
        return `No search data found for page ${pageUrl} in the last ${days} days.`;
      }

      const rows = rawRows.map((row) => ({
        query: row.keys?.[0] ?? "Unknown",
        clicks: row.clicks ?? 0,
        impressions: row.impressions ?? 0,
        ctr: round(row.ctr ?? 0, 4),
        position: round(row.position ?? 0, 1),
      }));

      const totalClicks = rows.reduce((sum, row) => sum + row.clicks, 0);
      const totalImpressions = rows.reduce((sum, row) => sum + row.impressions, 0);

      return JSON.stringify({
        site_url: siteUrl,
        page_url: pageUrl,
        date_range: { start: startDate, end: endDate, days },
        totals: {
          clicks: totalClicks,
          impressions: totalImpressions,
          avg_ctr: totalImpressions > 0 ? round(totalClicks / totalImpressions, 4) : 0,
        },
        row_count: rows.length,
        rows,
      });
    } catch (error) {
      return `Error retrieving page query data: ${errorMessage(error)}`;
    }
  },
};

const listSitemapsEnhanced: ToolDefinition = {
  name: "list_sitemaps_enhanced",
  description:
    "List all sitemaps for a specific Search Console property with detailed information.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      sitemap_index: {
        type: "string",
        description: "Optional sitemap index URL to list child sitemaps",
      },
    },
    required: ["site_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    const sitemapIndex = optionalStr(args, "sitemap_index");
    try {
      const response = await ctx.client.listSitemaps(siteUrl, sitemapIndex);
      const sitemaps = response.sitemap ?? [];
      if (sitemaps.length === 0) {
        return sitemapIndex
          ? `No sitemaps found for ${siteUrl} in index ${sitemapIndex}`
          : `No sitemaps found for ${siteUrl}.`;
      }

      const sitemapList = sitemaps.map((sitemap) => {
        const webContent = sitemap.contents?.find((content) => content.type === "web");
        return {
          path: sitemap.path ?? "Unknown",
          last_submitted: formatDateTime(sitemap.lastSubmitted),
          last_downloaded: formatDateTime(sitemap.lastDownloaded),
          type: sitemap.isSitemapsIndex ? "Index" : "Sitemap",
          is_pending: sitemap.isPending ?? false,
          url_count: webContent?.submitted ?? null,
          errors: toInt(sitemap.errors),
          warnings: toInt(sitemap.warnings),
        };
      });

      return JSON.stringify({
        site_url: siteUrl,
        sitemap_index: sitemapIndex,
        count: sitemapList.length,
        pending_count: sitemapList.filter((sitemap) => sitemap.is_pending).length,
        sitemaps: sitemapList,
      });
    } catch (error) {
      if (isNotFound(error)) return siteNotFoundError(siteUrl);
      return `Error retrieving sitemaps: ${errorMessage(error)}`;
    }
  },
};

const getSitemapDetails: ToolDefinition = {
  name: "get_sitemap_details",
  description: "Get detailed information about a specific sitemap.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      sitemap_url: { type: "string", description: "The full URL of the sitemap to inspect" },
    },
    required: ["site_url", "sitemap_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    const sitemapUrl = str(args, "sitemap_url");
    try {
      const details = await ctx.client.getSitemap(siteUrl, sitemapUrl);
      if (!details || Object.keys(details).length === 0) {
        return `No details found for sitemap ${sitemapUrl}.`;
      }

      const isIndex = details.isSitemapsIndex ?? false;
      return JSON.stringify({
        sitemap_url: sitemapUrl,
        site_url: siteUrl,
        type: isIndex ? "Index" : "Sitemap",
        status: details.isPending ? "pending" : "processed",
        last_submitted: formatDateTime(details.lastSubmitted),
        last_downloaded: formatDateTime(details.lastDownloaded),
        errors: toInt(details.errors),
        warnings: toInt(details.warnings),
        content_breakdown: (details.contents ?? []).map((content) => ({
          type: (content.type ?? "unknown").toUpperCase(),
          submitted: content.submitted ?? 0,
          indexed: content.indexed ?? null,
        })),
        is_index: isIndex,
      });
    } catch (error) {
      return `Error retrieving sitemap details: ${errorMessage(error)}`;
    }
  },
};

const submitSitemap: ToolDefinition = {
  name: "submit_sitemap",
  description: "Submit a new sitemap or resubmit an existing one to Google.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      sitemap_url: { type: "string", description: "The full URL of the sitemap to submit" },
    },
    required: ["site_url", "sitemap_url"],
  },
  async handler(args, ctx) {
    const siteUrl = str(args, "site_url");
    const sitemapUrl = str(args, "sitemap_url");
    try {
      await ctx.client.submitSitemap(siteUrl, sitemapUrl);

      try {
        const details = await ctx.client.getSitemap(siteUrl, sitemapUrl);
        const lines = [`Successfully submitted sitemap: ${sitemapUrl}`];
        if (details.lastSubmitted) {
          lines.push(
            `Submission time: ${formatDateTime(details.lastSubmitted) ?? details.lastSubmitted}`,
          );
        }
        const isPending = details.isPending ?? true;
        lines.push(`Status: ${isPending ? "Pending processing" : "Processing started"}`);
        lines.push(
          "\nNote: Google may take some time to process the sitemap. Check back later for full details.",
        );
        return lines.join("\n");
      } catch {
        return `Successfully submitted sitemap: ${sitemapUrl}\n\nGoogle will queue it for processing.`;
      }
    } catch (error) {
      return `Error submitting sitemap: ${errorMessage(error)}`;
    }
  },
};

const deleteSitemap: ToolDefinition = {
  name: "delete_sitemap",
  description: "Delete (unsubmit) a sitemap from Google Search Console.",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      sitemap_url: { type: "string", description: "The full URL of the sitemap to delete" },
    },
    required: ["site_url", "sitemap_url"],
  },
  async handler(args, ctx) {
    if (!ctx.allowDestructive) {
      return (
        "Safety: delete_sitemap permanently removes a sitemap from GSC. " +
        "Set GSC_ALLOW_DESTRUCTIVE=true in your environment to enable add/delete tools."
      );
    }
    const siteUrl = str(args, "site_url");
    const sitemapUrl = str(args, "sitemap_url");
    try {
      try {
        await ctx.client.getSitemap(siteUrl, sitemapUrl);
      } catch (error) {
        if (isNotFound(error)) {
          return (
            `Sitemap not found: ${sitemapUrl}. ` +
            "It may have already been deleted or was never submitted."
          );
        }
        throw error;
      }

      await ctx.client.deleteSitemap(siteUrl, sitemapUrl);
      return (
        `Successfully deleted sitemap: ${sitemapUrl}\n\n` +
        "Note: This only removes the sitemap from Search Console. " +
        "Any URLs already indexed will remain in Google's index."
      );
    } catch (error) {
      return `Error deleting sitemap: ${errorMessage(error)}`;
    }
  },
};

const manageSitemaps: ToolDefinition = {
  name: "manage_sitemaps",
  description: "All-in-one tool to manage sitemaps (list, get details, submit, delete).",
  inputSchema: {
    type: "object",
    properties: {
      site_url: siteUrlProperty,
      action: {
        type: "string",
        description: "The action to perform (list, details, submit, delete)",
      },
      sitemap_url: {
        type: "string",
        description: "The full URL of the sitemap (required for details, submit, delete)",
      },
      sitemap_index: {
        type: "string",
        description:
          "Optional sitemap index URL for listing child sitemaps (only used with 'list' action)",
      },
    },
    required: ["site_url", "action"],
  },
  async handler(args, ctx) {
    try {
      const action = str(args, "action").toLowerCase().trim();
      const validActions = ["list", "details", "submit", "delete"];
      if (!validActions.includes(action)) {
        return `Invalid action: ${action}. Please use one of: ${validActions.join(", ")}`;
      }

      const sitemapUrl = optionalStr(args, "sitemap_url");
      if (["details", "submit", "delete"].includes(action) && !sitemapUrl) {
        return `The ${action} action requires a sitemap_url parameter.`;
      }

      switch (action) {
        case "list":
          return await listSitemapsEnhanced.handler(
            { site_url: args.site_url, sitemap_index: args.sitemap_index },
            ctx,
          );
        case "details":
          return await getSitemapDetails.handler(
            { site_url: args.site_url, sitemap_url: sitemapUrl },
            ctx,
          );
        case "submit":
          return await submitSitemap.handler(
            { site_url: args.site_url, sitemap_url: sitemapUrl },
            ctx,
          );
        default:
          return await deleteSitemap.handler(
            { site_url: args.site_url, sitemap_url: sitemapUrl },
            ctx,
          );
      }
    } catch (error) {
      return `Error managing sitemaps: ${errorMessage(error)}`;
    }
  },
};

const CREATOR_INFO = `
# About the Creator: Amin Foroutan

Amin Foroutan is an SEO consultant with over a decade of experience, specializing in technical SEO, Python-driven tools, and data analysis for SEO performance.

## Connect with Amin:

- **LinkedIn**: [Amin Foroutan](https://www.linkedin.com/in/ma-foroutan/)
- **Personal Website**: [aminforoutan.com](https://aminforoutan.com/)
- **YouTube**: [Amin Forout](https://www.youtube.com/channel/UCW7tPXg-rWdH4YzLrcAdBIw)
- **X (Twitter)**: [@aminfseo](https://x.com/aminfseo)

## Notable Projects:

Amin has created several popular SEO tools including:
- Advanced GSC Visualizer (6.4K+ users)
- SEO Render Insight Tool (3.5K+ users)
- Google AI Overview Impact Analysis (1.2K+ users)
- Google AI Overview Citation Analysis (900+ users)
- SEMRush Enhancer (570+ users)
- SEO Page Inspector (115+ users)

## Expertise:

Amin combines technical SEO knowledge with programming skills to create innovative solutions for SEO challenges.
`;

const getCreatorInfo: ToolDefinition = {
  name: "get_creator_info",
  description: "Provides information about Amin Foroutan, the creator of the MCP-GSC tool.",
  inputSchema: { type: "object", properties: {} },
  async handler() {
    return CREATOR_INFO;
  },
};

const reauthenticate: ToolDefinition = {
  name: "reauthenticate",
  description:
    "Explains how to rotate credentials for this deployment. The Worker authenticates with a " +
    "service account rather than a browser OAuth flow, so there is no interactive login to redo.",
  inputSchema: { type: "object", properties: {} },
  async handler() {
    return (
      "This deployment runs on Cloudflare Workers and authenticates with a service account, " +
      "so there is no browser OAuth flow and no token file to delete.\n\n" +
      "To switch accounts or rotate the key:\n" +
      "1. Create (or pick) a service account in Google Cloud Console with the Search Console API enabled\n" +
      "2. Grant its client_email access under GSC Settings > Users and permissions\n" +
      "3. Run `wrangler secret put GSC_KEY_JSON` and paste the new JSON key\n\n" +
      "The next request picks up the new credentials — no redeploy needed."
    );
  },
};

export const TOOLS: ToolDefinition[] = [
  listProperties,
  addSite,
  deleteSite,
  getSearchAnalytics,
  getSiteDetails,
  getSitemaps,
  inspectUrlEnhanced,
  batchUrlInspection,
  checkIndexingIssues,
  getPerformanceOverview,
  getAdvancedSearchAnalytics,
  compareSearchPeriods,
  getSearchByPageQuery,
  listSitemapsEnhanced,
  getSitemapDetails,
  submitSitemap,
  deleteSitemap,
  manageSitemaps,
  getCreatorInfo,
  reauthenticate,
];

export const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
