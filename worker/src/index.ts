/**
 * Google Search Console MCP server on Cloudflare Workers.
 *
 * Transports:
 *   POST /mcp                       Streamable HTTP (stateless) — the modern transport
 *   GET  /sse  + POST /messages     Legacy HTTP+SSE, backed by a Durable Object
 */

import { DurableObject } from "cloudflare:workers";
import { GscClient } from "./gsc";
import {
  ErrorCode,
  handleMessage,
  isNotification,
  jsonRpcError,
  LATEST_PROTOCOL_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./mcp";
import { TOOLS, type ToolContext } from "./tools";

export interface Env {
  /** Service account JSON key (secret). */
  GSC_KEY_JSON?: string;
  /** When set, every MCP request must send `Authorization: Bearer <token>` (secret). */
  MCP_AUTH_TOKEN?: string;
  /** "all" (default, matches the GSC dashboard) or "final" (2-3 day lag). */
  GSC_DATA_STATE?: string;
  /** "true" enables add_site, delete_site and delete_sitemap. */
  GSC_ALLOW_DESTRUCTIVE?: string;
  SSE_SESSION?: DurableObjectNamespace<SseSession>;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  // Defensive: stops any intermediary from buffering the stream.
  "X-Accel-Buffering": "no",
  ...CORS_HEADERS,
};

function jsonResponse(body: unknown, status = 200, extraHeaders: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS, ...extraHeaders },
  });
}

/** Resolves the tool context (credentials + settings) from the Worker environment. */
export function buildToolContext(env: Env): ToolContext {
  const rawDataState = (env.GSC_DATA_STATE ?? "all").toLowerCase().trim();
  const dataState = rawDataState === "final" ? "final" : "all";
  const allowDestructive = ["true", "1", "yes"].includes(
    (env.GSC_ALLOW_DESTRUCTIVE ?? "false").toLowerCase().trim(),
  );

  return {
    client: GscClient.fromEnv(env.GSC_KEY_JSON),
    dataState,
    allowDestructive,
  };
}

/** Constant-time comparison, so a wrong token leaks nothing through timing. */
function secretsMatch(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Returns a 401 response when MCP_AUTH_TOKEN is configured and the request lacks it. */
function checkAuth(request: Request, env: Env): Response | null {
  const expected = env.MCP_AUTH_TOKEN?.trim();
  if (!expected) return null;

  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match || !secretsMatch(match[1].trim(), expected)) {
    return jsonResponse(
      jsonRpcError(null, ErrorCode.InvalidRequest, "Unauthorized: a valid bearer token is required."),
      401,
      { "WWW-Authenticate": 'Bearer realm="mcp"' },
    );
  }
  return null;
}

/**
 * Runs one or more JSON-RPC messages from a request body.
 * Returns the responses to send back (notifications produce none).
 */
async function processBody(
  body: unknown,
  ctx: ToolContext,
): Promise<JsonRpcResponse[]> {
  const messages: JsonRpcRequest[] = Array.isArray(body)
    ? (body as JsonRpcRequest[])
    : [body as JsonRpcRequest];

  const responses: JsonRpcResponse[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") {
      responses.push(jsonRpcError(null, ErrorCode.InvalidRequest, "Invalid JSON-RPC message."));
      continue;
    }
    const response = await handleMessage(message, ctx);
    if (response) responses.push(response);
  }
  return responses;
}

/** POST /mcp — stateless Streamable HTTP. */
async function handleStreamableHttp(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(
      jsonRpcError(null, ErrorCode.ParseError, "Request body is not valid JSON."),
      400,
    );
  }

  const responses = await processBody(body, buildToolContext(env));

  // Every message was a notification — nothing to send back.
  if (responses.length === 0) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  const payload = Array.isArray(body) ? responses : responses[0];
  const accept = request.headers.get("Accept") ?? "";

  // Clients that only speak SSE get the same payload as a single framed event.
  if (!accept.includes("application/json") && accept.includes("text/event-stream")) {
    return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
      headers: SSE_HEADERS,
    });
  }

  return jsonResponse(payload);
}

/**
 * Legacy HTTP+SSE transport.
 *
 * The stream opened by GET /sse and the messages POSTed to /messages are separate
 * HTTP requests, so they need a shared home: one Durable Object per session id.
 */
export class SseSession extends DurableObject<Env> {
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private keepAlive: ReturnType<typeof setInterval> | null = null;
  private readonly encoder = new TextEncoder();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/open")) return this.openStream(url);
    if (url.pathname.endsWith("/message")) return this.receiveMessage(request);
    return new Response("Not found", { status: 404 });
  }

  private openStream(url: URL): Response {
    // A second GET for the same session replaces the first — the old stream is dead.
    this.closeStream();

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    this.writer = writable.getWriter();

    const sessionId = url.searchParams.get("sessionId") ?? "";
    const messagePath = url.searchParams.get("messagePath") ?? "/messages";
    const endpoint = `${messagePath}?sessionId=${encodeURIComponent(sessionId)}`;

    // The client learns where to POST from this first event.
    void this.write(`event: endpoint\ndata: ${endpoint}\n\n`);

    // Comment frames keep intermediaries from timing the connection out.
    this.keepAlive = setInterval(() => {
      void this.write(": keepalive\n\n");
    }, 25_000);

    return new Response(readable, { headers: SSE_HEADERS });
  }

  private async receiveMessage(request: Request): Promise<Response> {
    if (!this.writer) {
      return jsonResponse(
        jsonRpcError(
          null,
          ErrorCode.InvalidRequest,
          "No open SSE stream for this session. Reconnect to /sse first.",
        ),
        404,
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        jsonRpcError(null, ErrorCode.ParseError, "Request body is not valid JSON."),
        400,
      );
    }

    const ctx = buildToolContext(this.env);

    // The HTTP response is just an ack; results travel over the SSE stream.
    const messages: JsonRpcRequest[] = Array.isArray(body)
      ? (body as JsonRpcRequest[])
      : [body as JsonRpcRequest];

    for (const message of messages) {
      if (!message || typeof message !== "object" || isNotification(message)) continue;
      const response = await handleMessage(message, ctx);
      if (response) {
        await this.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      }
    }

    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  private async write(chunk: string): Promise<void> {
    if (!this.writer) return;
    try {
      await this.writer.write(this.encoder.encode(chunk));
    } catch {
      // The client went away mid-write; drop the stream.
      this.closeStream();
    }
  }

  private closeStream(): void {
    if (this.keepAlive !== null) {
      clearInterval(this.keepAlive);
      this.keepAlive = null;
    }
    if (this.writer) {
      const writer = this.writer;
      this.writer = null;
      void writer.close().catch(() => {});
    }
  }
}

function landingPage(env: Env): Response {
  return jsonResponse({
    name: SERVER_NAME,
    version: SERVER_VERSION,
    description: "Google Search Console MCP server running on Cloudflare Workers",
    protocol_version: LATEST_PROTOCOL_VERSION,
    endpoints: {
      streamable_http: "POST /mcp",
      sse: "GET /sse",
      sse_messages: "POST /messages?sessionId=...",
      health: "GET /health",
    },
    tool_count: TOOLS.length,
    tools: TOOLS.map((tool) => tool.name),
    auth_required: Boolean(env.MCP_AUTH_TOKEN?.trim()),
    credentials_configured: Boolean(env.GSC_KEY_JSON?.trim()),
    data_state: (env.GSC_DATA_STATE ?? "all").toLowerCase().trim(),
    destructive_tools_enabled: ["true", "1", "yes"].includes(
      (env.GSC_ALLOW_DESTRUCTIVE ?? "false").toLowerCase().trim(),
    ),
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === "GET" && (path === "/" || path === "/health")) {
      return landingPage(env);
    }

    const unauthorized = checkAuth(request, env);
    if (unauthorized) return unauthorized;

    // --- Streamable HTTP ---
    if (path === "/mcp" || path === "/rpc") {
      if (request.method === "POST") return handleStreamableHttp(request, env);
      if (request.method === "DELETE") {
        // Stateless server: there is no session to terminate, but say so cleanly.
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      return jsonResponse(
        jsonRpcError(
          null,
          ErrorCode.InvalidRequest,
          "This endpoint is stateless and does not offer a server-initiated stream. " +
            "POST JSON-RPC messages here, or use GET /sse for the legacy transport.",
        ),
        405,
        { Allow: "POST, DELETE, OPTIONS" },
      );
    }

    // --- Legacy HTTP+SSE ---
    if (path === "/sse" || path === "/messages") {
      if (!env.SSE_SESSION) {
        return jsonResponse(
          jsonRpcError(
            null,
            ErrorCode.InternalError,
            "The SSE transport needs the SSE_SESSION Durable Object binding. Use POST /mcp instead.",
          ),
          501,
        );
      }

      if (path === "/sse" && request.method === "GET") {
        const sessionId = crypto.randomUUID();
        const stub = env.SSE_SESSION.get(env.SSE_SESSION.idFromName(sessionId));
        const target = new URL(request.url);
        target.pathname = "/open";
        target.searchParams.set("sessionId", sessionId);
        target.searchParams.set("messagePath", "/messages");
        return stub.fetch(new Request(target.toString(), { method: "GET" }));
      }

      if (path === "/messages" && request.method === "POST") {
        const sessionId = url.searchParams.get("sessionId") ?? url.searchParams.get("session_id");
        if (!sessionId) {
          return jsonResponse(
            jsonRpcError(null, ErrorCode.InvalidParams, "Missing 'sessionId' query parameter."),
            400,
          );
        }
        const stub = env.SSE_SESSION.get(env.SSE_SESSION.idFromName(sessionId));
        const target = new URL(request.url);
        target.pathname = "/message";
        return stub.fetch(
          new Request(target.toString(), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: await request.text(),
          }),
        );
      }

      return jsonResponse(
        jsonRpcError(null, ErrorCode.InvalidRequest, `Method ${request.method} not allowed on ${path}.`),
        405,
      );
    }

    return jsonResponse(
      jsonRpcError(null, ErrorCode.InvalidRequest, `Not found: ${path}. MCP endpoint is POST /mcp.`),
      404,
    );
  },
};
