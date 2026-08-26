/**
 * Thin Search Console REST client.
 *
 * Replaces googleapiclient's `build("searchconsole", "v1")` service object with
 * plain fetch calls against the same endpoints.
 */

import { getAccessToken, parseServiceAccountKey, type ServiceAccountKey } from "./google-auth";

const WEBMASTERS_BASE = "https://www.googleapis.com/webmasters/v3";
const INSPECTION_ENDPOINT =
  "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";

/** Mirrors googleapiclient's HttpError so tool code can branch on status. */
export class GscHttpError extends Error {
  readonly status: number;
  readonly reason: string;
  readonly apiMessage: string;

  constructor(status: number, apiMessage: string, reason: string) {
    // The Python tools test `"404" in str(e)`; keeping the code in the message
    // preserves that behaviour for the ported string checks.
    super(`HTTP ${status}: ${apiMessage}`);
    this.name = "GscHttpError";
    this.status = status;
    this.apiMessage = apiMessage;
    this.reason = reason;
  }
}

export class GscClient {
  private readonly rawKeyJson: string | undefined;
  private key: ServiceAccountKey | null = null;

  constructor(rawKeyJson: string | undefined) {
    this.rawKeyJson = rawKeyJson;
  }

  static fromEnv(rawKeyJson: string | undefined): GscClient {
    return new GscClient(rawKeyJson);
  }

  /**
   * Parsed lazily so that tools/list and credential-free tools work on a Worker
   * that has no key configured yet — only calls to Google need one.
   */
  private serviceAccount(): ServiceAccountKey {
    if (!this.key) this.key = parseServiceAccountKey(this.rawKeyJson);
    return this.key;
  }

  private async request<T>(
    method: string,
    url: string,
    body?: unknown,
  ): Promise<T> {
    const token = await getAccessToken(this.serviceAccount());
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };

    const response = await fetch(url, init);
    const text = await response.text();

    if (!response.ok) {
      let apiMessage = text;
      let reason = "";
      try {
        const parsed = JSON.parse(text) as {
          error?: { message?: string; errors?: Array<{ reason?: string }> };
        };
        apiMessage = parsed.error?.message ?? text;
        reason = parsed.error?.errors?.[0]?.reason ?? "";
      } catch {
        // Non-JSON error body — fall back to the raw text.
      }
      throw new GscHttpError(response.status, apiMessage, reason);
    }

    if (!text) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return {} as T;
    }
  }

  // --- sites ---------------------------------------------------------------

  listSites(): Promise<SiteListResponse> {
    return this.request("GET", `${WEBMASTERS_BASE}/sites`);
  }

  getSite(siteUrl: string): Promise<SiteEntry> {
    return this.request("GET", `${WEBMASTERS_BASE}/sites/${encodeURIComponent(siteUrl)}`);
  }

  addSite(siteUrl: string): Promise<SiteEntry> {
    return this.request("PUT", `${WEBMASTERS_BASE}/sites/${encodeURIComponent(siteUrl)}`);
  }

  deleteSite(siteUrl: string): Promise<void> {
    return this.request("DELETE", `${WEBMASTERS_BASE}/sites/${encodeURIComponent(siteUrl)}`);
  }

  // --- search analytics ----------------------------------------------------

  querySearchAnalytics(
    siteUrl: string,
    body: SearchAnalyticsRequest,
  ): Promise<SearchAnalyticsResponse> {
    return this.request(
      "POST",
      `${WEBMASTERS_BASE}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
      body,
    );
  }

  // --- sitemaps ------------------------------------------------------------

  listSitemaps(siteUrl: string, sitemapIndex?: string | null): Promise<SitemapListResponse> {
    const url = new URL(`${WEBMASTERS_BASE}/sites/${encodeURIComponent(siteUrl)}/sitemaps`);
    if (sitemapIndex) url.searchParams.set("sitemapIndex", sitemapIndex);
    return this.request("GET", url.toString());
  }

  getSitemap(siteUrl: string, feedpath: string): Promise<SitemapEntry> {
    return this.request("GET", this.sitemapUrl(siteUrl, feedpath));
  }

  submitSitemap(siteUrl: string, feedpath: string): Promise<void> {
    return this.request("PUT", this.sitemapUrl(siteUrl, feedpath));
  }

  deleteSitemap(siteUrl: string, feedpath: string): Promise<void> {
    return this.request("DELETE", this.sitemapUrl(siteUrl, feedpath));
  }

  private sitemapUrl(siteUrl: string, feedpath: string): string {
    return `${WEBMASTERS_BASE}/sites/${encodeURIComponent(siteUrl)}/sitemaps/${encodeURIComponent(
      feedpath,
    )}`;
  }

  // --- URL inspection ------------------------------------------------------

  inspectUrl(siteUrl: string, inspectionUrl: string): Promise<UrlInspectionResponse> {
    return this.request("POST", INSPECTION_ENDPOINT, { siteUrl, inspectionUrl });
  }
}

// --- API response shapes (only the fields the tools read) -------------------

export interface SiteEntry {
  siteUrl?: string;
  permissionLevel?: string;
  siteVerificationInfo?: {
    verificationState?: string;
    verifiedUser?: string;
    verificationMethod?: string;
  };
  ownershipInfo?: { owner?: string; verificationMethod?: string };
}

export interface SiteListResponse {
  siteEntry?: SiteEntry[];
}

export interface SearchAnalyticsFilter {
  dimension: string;
  operator: string;
  expression: string;
}

export interface SearchAnalyticsRequest {
  startDate: string;
  endDate: string;
  dimensions: string[];
  rowLimit?: number;
  startRow?: number;
  searchType?: string;
  dataState?: string;
  orderBy?: Array<{ metric: string; direction: string }>;
  dimensionFilterGroups?: Array<{ filters: SearchAnalyticsFilter[] }>;
}

export interface SearchAnalyticsRow {
  keys?: string[];
  clicks?: number;
  impressions?: number;
  ctr?: number;
  position?: number;
}

export interface SearchAnalyticsResponse {
  rows?: SearchAnalyticsRow[];
}

export interface SitemapContent {
  type?: string;
  submitted?: string | number;
  indexed?: string | number;
}

export interface SitemapEntry {
  path?: string;
  lastSubmitted?: string;
  lastDownloaded?: string;
  isPending?: boolean;
  isSitemapsIndex?: boolean;
  errors?: string | number;
  warnings?: string | number;
  contents?: SitemapContent[];
}

export interface SitemapListResponse {
  sitemap?: SitemapEntry[];
}

export interface UrlInspectionResponse {
  inspectionResult?: {
    inspectionResultLink?: string;
    indexStatusResult?: {
      verdict?: string;
      coverageState?: string;
      lastCrawlTime?: string;
      pageFetchState?: string;
      robotsTxtState?: string;
      indexingState?: string;
      googleCanonical?: string;
      userCanonical?: string;
      crawledAs?: string;
      referringUrls?: string[];
    };
    richResultsResult?: {
      verdict?: string;
      detectedItems?: Array<{ richResultType?: string }>;
      richResultsIssues?: Array<{ severity?: string; message?: string }>;
    };
  };
}
