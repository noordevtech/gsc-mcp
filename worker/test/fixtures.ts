/** Shared test helpers: a throwaway RSA service account key and a fake GSC client. */

function toPem(der: ArrayBuffer): string {
  const bytes = new Uint8Array(der);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const body = btoa(binary).replace(/(.{64})/g, "$1\n");
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

export interface TestKeyPair {
  serviceAccountJson: string;
  publicKey: CryptoKey;
  clientEmail: string;
}

/** Generates a real RS256 key pair so JWT assertions can actually be verified. */
export async function makeServiceAccountKey(
  clientEmail = "gsc-test@example.iam.gserviceaccount.com",
): Promise<TestKeyPair> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const pkcs8 = (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer;
  return {
    clientEmail,
    publicKey: pair.publicKey,
    serviceAccountJson: JSON.stringify({
      type: "service_account",
      project_id: "test-project",
      private_key_id: "test-key-id",
      private_key: toPem(pkcs8),
      client_email: clientEmail,
      token_uri: "https://oauth2.googleapis.com/token",
    }),
  };
}

/** Records the calls a tool makes and replays canned responses. */
export class FakeGscClient {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  responses: Record<string, unknown> = {};
  errors: Record<string, Error> = {};

  private resolve(method: string, args: unknown[]): never | unknown {
    this.calls.push({ method, args });
    if (this.errors[method]) throw this.errors[method];
    if (method in this.responses) return this.responses[method];
    return {};
  }

  listSites = async () => this.resolve("listSites", []);
  getSite = async (siteUrl: string) => this.resolve("getSite", [siteUrl]);
  addSite = async (siteUrl: string) => this.resolve("addSite", [siteUrl]);
  deleteSite = async (siteUrl: string) => this.resolve("deleteSite", [siteUrl]);
  querySearchAnalytics = async (siteUrl: string, body: unknown) => {
    this.calls.push({ method: "querySearchAnalytics", args: [siteUrl, body] });
    if (this.errors.querySearchAnalytics) throw this.errors.querySearchAnalytics;
    const queued = this.searchAnalyticsQueue.shift();
    if (queued !== undefined) return queued;
    return this.responses.querySearchAnalytics ?? {};
  };
  /** Tools that issue two analytics queries pull from this queue in order. */
  searchAnalyticsQueue: unknown[] = [];
  listSitemaps = async (siteUrl: string, sitemapIndex?: string | null) =>
    this.resolve("listSitemaps", [siteUrl, sitemapIndex]);
  getSitemap = async (siteUrl: string, feedpath: string) =>
    this.resolve("getSitemap", [siteUrl, feedpath]);
  submitSitemap = async (siteUrl: string, feedpath: string) =>
    this.resolve("submitSitemap", [siteUrl, feedpath]);
  deleteSitemap = async (siteUrl: string, feedpath: string) =>
    this.resolve("deleteSitemap", [siteUrl, feedpath]);
  inspectUrl = async (siteUrl: string, inspectionUrl: string) => {
    this.calls.push({ method: "inspectUrl", args: [siteUrl, inspectionUrl] });
    if (this.errors.inspectUrl) throw this.errors.inspectUrl;
    const perUrl = this.inspectionsByUrl[inspectionUrl];
    if (perUrl !== undefined) {
      if (perUrl instanceof Error) throw perUrl;
      return perUrl;
    }
    return this.responses.inspectUrl ?? {};
  };
  inspectionsByUrl: Record<string, unknown> = {};
}

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface FetchMock {
  calls: RecordedRequest[];
  restore(): void;
}

/**
 * Replaces globalThis.fetch for the duration of a test, recording every outbound
 * request and delegating the response to `handler`.
 */
export function installFetchMock(
  handler: (request: RecordedRequest) => Response | Promise<Response>,
): FetchMock {
  const original = globalThis.fetch;
  const calls: RecordedRequest[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const recorded: RecordedRequest = {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
      // Decoded from bytes rather than .text() so form bodies don't trip a runtime warning.
      body: ["GET", "HEAD", "DELETE"].includes(request.method)
        ? null
        : new TextDecoder().decode(await request.arrayBuffer()),
    };
    calls.push(recorded);
    return handler(recorded);
  }) as typeof fetch;

  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** Standard happy-path token response for the Google OAuth token endpoint. */
export function tokenResponse(accessToken = "test-access-token", expiresIn = 3600): Response {
  return Response.json({ access_token: accessToken, expires_in: expiresIn });
}
