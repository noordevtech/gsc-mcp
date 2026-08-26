import { afterEach, describe, expect, it } from "vitest";
import { GscClient, GscHttpError } from "../src/gsc";
import { _resetAuthCaches } from "../src/google-auth";
import { installFetchMock, makeServiceAccountKey, tokenResponse, type FetchMock } from "./fixtures";

let mock: FetchMock | null = null;

afterEach(() => {
  mock?.restore();
  mock = null;
  _resetAuthCaches();
});

async function clientWithResponses(
  respond: (url: string, method: string, body: string | null) => Response,
): Promise<{ client: GscClient; mock: FetchMock }> {
  const { serviceAccountJson } = await makeServiceAccountKey();
  const fetchMock = installFetchMock((request) => {
    if (request.url.startsWith("https://oauth2.googleapis.com/")) return tokenResponse();
    return respond(request.url, request.method, request.body);
  });
  mock = fetchMock;
  return { client: new GscClient(serviceAccountJson), mock: fetchMock };
}

describe("GscClient", () => {
  it("does not touch credentials until a request is made", () => {
    // tools/list and the offline tools must work on a Worker with no key set.
    expect(() => GscClient.fromEnv(undefined)).not.toThrow();
  });

  it("reports a missing key with actionable guidance on first use", async () => {
    const client = GscClient.fromEnv(undefined);
    await expect(client.listSites()).rejects.toThrow(/GSC_KEY_JSON is not set/);
  });

  it("sends the bearer token and hits the documented endpoints", async () => {
    const { client, mock: fetchMock } = await clientWithResponses(() =>
      Response.json({ siteEntry: [{ siteUrl: "https://example.com/" }] }),
    );

    await client.listSites();

    const apiCall = fetchMock.calls[1];
    expect(apiCall.url).toBe("https://www.googleapis.com/webmasters/v3/sites");
    expect(apiCall.headers.authorization).toBe("Bearer test-access-token");
  });

  it("URL-encodes domain properties and sitemap feed paths", async () => {
    const { client, mock: fetchMock } = await clientWithResponses(() => Response.json({}));

    await client.getSite("sc-domain:example.com");
    await client.getSitemap("sc-domain:example.com", "https://example.com/sitemap.xml");

    const urls = fetchMock.calls.filter((call) => call.url.includes("webmasters")).map((c) => c.url);
    expect(urls[0]).toBe("https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com");
    expect(urls[1]).toBe(
      "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps/" +
        "https%3A%2F%2Fexample.com%2Fsitemap.xml",
    );
  });

  it("passes the sitemapIndex query parameter through", async () => {
    const { client, mock: fetchMock } = await clientWithResponses(() => Response.json({}));
    await client.listSitemaps("https://example.com/", "https://example.com/sitemap_index.xml");

    expect(fetchMock.calls[1].url).toContain(
      "sitemaps?sitemapIndex=https%3A%2F%2Fexample.com%2Fsitemap_index.xml",
    );
  });

  it("posts URL inspections to the searchconsole v1 endpoint", async () => {
    const { client, mock: fetchMock } = await clientWithResponses(() => Response.json({}));
    await client.inspectUrl("https://example.com/", "https://example.com/page");

    const call = fetchMock.calls[1];
    expect(call.url).toBe("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect");
    expect(JSON.parse(call.body ?? "{}")).toEqual({
      siteUrl: "https://example.com/",
      inspectionUrl: "https://example.com/page",
    });
  });

  it("turns API errors into GscHttpError with status, message and reason", async () => {
    const { client } = await clientWithResponses(() =>
      Response.json(
        { error: { message: "User does not have sufficient permission.", errors: [{ reason: "forbidden" }] } },
        { status: 403 },
      ),
    );

    await expect(client.listSites()).rejects.toMatchObject({
      status: 403,
      reason: "forbidden",
      apiMessage: "User does not have sufficient permission.",
    });
  });

  it("keeps the status code in the message so 404 checks still work", async () => {
    const { client } = await clientWithResponses(() =>
      Response.json({ error: { message: "Not found" } }, { status: 404 }),
    );

    const error = await client.getSite("https://missing.example/").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GscHttpError);
    expect(String(error)).toContain("404");
  });

  it("tolerates empty bodies from DELETE and PUT", async () => {
    const { client } = await clientWithResponses(() => new Response(null, { status: 204 }));
    await expect(client.deleteSitemap("https://example.com/", "sm.xml")).resolves.toBeDefined();
  });
});
