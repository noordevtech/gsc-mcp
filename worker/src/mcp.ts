/**
 * MCP JSON-RPC handling, transport-agnostic.
 *
 * `handleMessage` takes one parsed JSON-RPC message and returns the response to
 * send back, or null for notifications (which get no response).
 */

import { TOOLS, TOOLS_BY_NAME, type ToolContext } from "./tools";

export const SERVER_NAME = "gsc-server";
export const SERVER_VERSION = "0.3.0";

/** Newest first. The client's requested version wins when we support it. */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const;

export function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function jsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function isNotification(message: JsonRpcRequest): boolean {
  return message.id === undefined || message.id === null;
}

export async function handleMessage(
  message: JsonRpcRequest,
  ctx: ToolContext,
): Promise<JsonRpcResponse | null> {
  const id = message.id ?? null;
  const method = message.method;

  if (!method || typeof method !== "string") {
    return isNotification(message)
      ? null
      : jsonRpcError(id, ErrorCode.InvalidRequest, "Request is missing a 'method' field.");
  }

  // Notifications never get a response, whatever they are.
  if (isNotification(message)) return null;

  switch (method) {
    case "initialize": {
      const requested = String(message.params?.protocolVersion ?? "");
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    }

    case "ping":
      return jsonRpcResult(id, {});

    case "tools/list":
      return jsonRpcResult(id, {
        tools: TOOLS.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });

    case "tools/call": {
      const name = String(message.params?.name ?? "");
      const tool = TOOLS_BY_NAME.get(name);
      if (!tool) {
        return jsonRpcError(id, ErrorCode.InvalidParams, `Unknown tool: ${name}`);
      }

      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const text = await tool.handler(args, ctx);
        return jsonRpcResult(id, { content: [{ type: "text", text }] });
      } catch (error) {
        // Tool handlers catch their own errors; anything reaching here is a bug,
        // reported as a tool error so the client can show it rather than drop it.
        const text = error instanceof Error ? error.message : String(error);
        return jsonRpcResult(id, {
          content: [{ type: "text", text: `Error: ${text}` }],
          isError: true,
        });
      }
    }

    // Declared-but-empty capabilities: answer politely instead of erroring, since
    // some clients probe these on connect.
    case "resources/list":
      return jsonRpcResult(id, { resources: [] });
    case "resources/templates/list":
      return jsonRpcResult(id, { resourceTemplates: [] });
    case "prompts/list":
      return jsonRpcResult(id, { prompts: [] });

    default:
      return jsonRpcError(id, ErrorCode.MethodNotFound, `Method not found: ${method}`);
  }
}
