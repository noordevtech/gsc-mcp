import { env as testEnv } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";
import { _resetAuthCaches } from "../src/google-auth";
import { installFetchMock, makeServiceAccountKey, tokenResponse, type FetchMock } from "./fixtures";

let mock: FetchMock | null = null;

afterEach(() => {
  mock?.restore();
  mock = null;
  _resetAuthCaches();
});

/** The configured bindings (including the Durable Object namespace) plus overrides. */
function makeEnv(overrides: Partial<Env> = {}): Env {
  return { ...(testEnv as unknown as Env), ...overrides };
}

function rpc(body: unknown, init: RequestInit = {}, path = "/mcp"): Request {
  return new Request(`https://gsc.example.workers.dev${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...(init.headers ?? {}) },
    body: JSON.stringify(body),
    ...init,
  });
}

async function jsonOf(response: Response): Promise<any> {
  return response.json();
}

describe("landing page", () => {
  it("reports configuration without leaking secrets", async () => {
    const response = await worker.fetch(
      new Request("https://gsc.example.workers.dev/"),
      makeEnv({ GSC_KEY_JSON: "{}", MCP_AUTH_TOKEN: "hunter2" }),
    );
    const body = await jsonOf(response);

    expect(response.status).toBe(200);
    expect(body.name).toBe("gsc-server");
    expect(body.tool_count).toBe(20);
    expect(body.auth_required).toBe(true);
    expect(body.credentials_configured).toBe(true);
    expect(JSON.stringify(body)).not.toContain("hunter2");
  });

  it("serves /health without a bearer token", async () => {
    const response = await worker.fetch(
      new Request("https://gsc.example.workers.dev/health"),
      makeEnv({ MCP_AUTH_TOKEN: "hunter2" }),
    );
    expect(response.status).toBe(200);
  });
});

describe("authentication", () => {
  it("is open when no token is configured", async () => {
    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      makeEnv(),
    );
    expect(response.status).toBe(200);
  });

  it("rejects a missing or wrong bearer token", async () => {
    const env = makeEnv({ MCP_AUTH_TOKEN: "hunter2" });

    const missing = await worker.fetch(rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }), env);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("WWW-Authenticate")).toContain("Bearer");

    const wrong = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {
        headers: { Authorization: "Bearer wrong-token" },
      }),
      env,
    );
    expect(wrong.status).toBe(401);
  });

  it("accepts the configured token", async () => {
    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {
        headers: { Authorization: "Bearer hunter2" },
      }),
      makeEnv({ MCP_AUTH_TOKEN: "hunter2" }),
    );
    expect(response.status).toBe(200);
  });
});

describe("streamable HTTP transport", () => {
  it("negotiates the protocol version the client asked for", async () => {
    const response = await worker.fetch(
      rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
      makeEnv(),
    );

    const body = await jsonOf(response);
    expect(body.result.protocolVersion).toBe("2024-11-05");
    expect(body.result.serverInfo.name).toBe("gsc-server");
    expect(body.result.capabilities.tools).toBeDefined();
  });

  it("falls back to the newest version for an unknown one", async () => {
    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } }),
      makeEnv(),
    );
    expect((await jsonOf(response)).result.protocolVersion).toBe("2025-06-18");
  });

  it("lists all tools with schemas and no credentials configured", async () => {
    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      makeEnv({ GSC_KEY_JSON: undefined }),
    );

    const body = await jsonOf(response);
    expect(body.result.tools).toHaveLength(20);
    for (const tool of body.result.tools) {
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("runs a tool end to end against Google", async () => {
    const { serviceAccountJson } = await makeServiceAccountKey();
    mock = installFetchMock((request) => {
      if (request.url.startsWith("https://oauth2.googleapis.com/")) return tokenResponse();
      if (request.url === "https://www.googleapis.com/webmasters/v3/sites") {
        return Response.json({
          siteEntry: [{ siteUrl: "https://example.com/", permissionLevel: "siteOwner" }],
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_properties", arguments: {} } }),
      makeEnv({ GSC_KEY_JSON: serviceAccountJson }),
    );

    const body = await jsonOf(response);
    expect(JSON.parse(body.result.content[0].text)).toEqual({
      count: 1,
      properties: [{ site_url: "https://example.com/", permission_level: "siteOwner" }],
    });
  });

  it("returns the credentials message rather than a crash when no key is set", async () => {
    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_properties" } }),
      makeEnv({ GSC_KEY_JSON: undefined }),
    );

    const body = await jsonOf(response);
    expect(body.result.content[0].text).toContain("wrangler secret put GSC_KEY_JSON");
  });

  it("reports unknown tools and methods as JSON-RPC errors", async () => {
    const unknownTool = await jsonOf(
      await worker.fetch(
        rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } }),
        makeEnv(),
      ),
    );
    expect(unknownTool.error.code).toBe(-32602);

    const unknownMethod = await jsonOf(
      await worker.fetch(rpc({ jsonrpc: "2.0", id: 6, method: "does/not/exist" }), makeEnv()),
    );
    expect(unknownMethod.error.code).toBe(-32601);
  });

  it("acknowledges notifications with 202 and no body", async () => {
    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", method: "notifications/initialized" }),
      makeEnv(),
    );
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });

  it("answers batched requests with an array", async () => {
    const response = await worker.fetch(
      rpc([
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ]),
      makeEnv(),
    );

    const body = await jsonOf(response);
    expect(Array.isArray(body)).toBe(true);
    expect(body.map((entry: { id: number }) => entry.id)).toEqual([1, 2]);
  });

  it("frames the reply as SSE for clients that only accept event streams", async () => {
    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 7, method: "ping" }, { headers: { Accept: "text/event-stream" } }),
      makeEnv(),
    );

    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    const text = await response.text();
    expect(text).toContain("event: message");
    expect(text).toContain('"id":7');
  });

  it("rejects malformed JSON with a parse error", async () => {
    const response = await worker.fetch(
      new Request("https://gsc.example.workers.dev/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      }),
      makeEnv(),
    );
    expect(response.status).toBe(400);
    expect((await jsonOf(response)).error.code).toBe(-32700);
  });

  it("answers GET /mcp with 405 and an Allow header", async () => {
    const response = await worker.fetch(
      new Request("https://gsc.example.workers.dev/mcp"),
      makeEnv(),
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toContain("POST");
  });

  it("handles CORS preflight", async () => {
    const response = await worker.fetch(
      new Request("https://gsc.example.workers.dev/mcp", { method: "OPTIONS" }),
      makeEnv(),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("404s an unknown path", async () => {
    const response = await worker.fetch(
      new Request("https://gsc.example.workers.dev/nope"),
      makeEnv(),
    );
    expect(response.status).toBe(404);
  });
});

describe("legacy SSE transport", () => {
  /** Reads SSE frames from a single long-lived reader, skipping keepalive comments. */
  function eventReader(response: Response) {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const pending: string[] = [];
    let buffer = "";

    return {
      async next(count: number): Promise<string[]> {
        const events: string[] = [];
        while (events.length < count) {
          if (pending.length > 0) {
            events.push(pending.shift()!);
            continue;
          }
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index = buffer.indexOf("\n\n");
          while (index !== -1) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            if (!frame.startsWith(":")) pending.push(frame);
            index = buffer.indexOf("\n\n");
          }
        }
        return events;
      },
      close() {
        void reader.cancel();
      },
    };
  }

  it("advertises a message endpoint and delivers replies over the stream", async () => {
    const env = makeEnv();
    const streamResponse = await worker.fetch(
      new Request("https://gsc.example.workers.dev/sse"),
      env,
    );
    expect(streamResponse.headers.get("Content-Type")).toContain("text/event-stream");

    const events = eventReader(streamResponse);
    const [endpointEvent] = await events.next(1);
    expect(endpointEvent).toContain("event: endpoint");

    const endpoint = endpointEvent.split("data: ")[1];
    expect(endpoint).toMatch(/^\/messages\?sessionId=/);

    const postResponse = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {}, endpoint),
      env,
    );
    expect(postResponse.status).toBe(202);

    const [messageEvent] = await events.next(1);
    expect(messageEvent).toContain("event: message");
    const payload = JSON.parse(messageEvent.split("data: ")[1]);
    expect(payload.id).toBe(1);
    expect(payload.result.tools).toHaveLength(20);

    events.close();
  });

  it("rejects a message for a session with no open stream", async () => {
    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, {}, "/messages?sessionId=does-not-exist"),
      makeEnv(),
    );
    expect(response.status).toBe(404);
  });

  it("requires a sessionId on /messages", async () => {
    const response = await worker.fetch(
      rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, {}, "/messages"),
      makeEnv(),
    );
    expect(response.status).toBe(400);
  });

  it("points at /mcp when the Durable Object binding is absent", async () => {
    const response = await worker.fetch(
      new Request("https://gsc.example.workers.dev/sse"),
      makeEnv({ SSE_SESSION: undefined }),
    );
    expect(response.status).toBe(501);
    expect((await jsonOf(response)).error.message).toContain("POST /mcp");
  });
});
