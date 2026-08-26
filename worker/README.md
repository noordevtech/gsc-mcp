# GSC MCP on Cloudflare Workers

The same Google Search Console MCP server as `gsc_server.py`, rewritten in TypeScript so it
runs on Cloudflare Workers instead of a container.

## Why a rewrite rather than a lift-and-shift

The Coolify container ran `python gsc_server.py` behind `mcp-proxy`. Neither piece can run on
Workers: Python Workers execute Pyodide, and `google-api-python-client` / `google-auth` depend on
`httplib2` and OS sockets, which Pyodide does not provide. There is also no long-lived process to
host a stdio server, and no filesystem to hold `gsckey.json`.

So the pieces map across like this:

| Container | Worker |
|---|---|
| `mcp-proxy` translating stdio ↔ SSE | The Worker speaks MCP over HTTP directly |
| `google-auth` service account flow | JWT assertion signed with WebCrypto (`src/google-auth.ts`) |
| `googleapiclient.discovery.build(...)` | `fetch` against the same REST endpoints (`src/gsc.ts`) |
| `$GSC_KEY_JSON` written to `/app/gsckey.json` | `GSC_KEY_JSON` secret, parsed in memory |
| 9 container restarts, always-on cost | Stateless isolate, scales to zero |

All 20 tools are ported with identical names, arguments and response shapes — see
`test/tools.test.ts`, which pins the behaviour against the Python originals.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/mcp` | Streamable HTTP — the current MCP transport. Stateless. |
| `GET` | `/sse` | Legacy HTTP+SSE stream. Replies to the `/messages` endpoint it advertises. |
| `POST` | `/messages?sessionId=…` | Message channel for the legacy SSE transport. |
| `GET` | `/` or `/health` | Configuration summary and tool list. No auth required. |

Point new clients at `/mcp`. `/sse` exists so clients still configured against the Coolify
deployment keep working; it is backed by a Durable Object because the stream and the messages
arrive as separate HTTP requests.

## Deploy

```bash
cd worker
npm install
npx wrangler login

# The service account JSON key, pasted verbatim — the same value as GSC_KEY_JSON in Coolify.
npx wrangler secret put GSC_KEY_JSON

# Strongly recommended: require a bearer token on every MCP request.
npx wrangler secret put MCP_AUTH_TOKEN

npx wrangler deploy
```

Then map the hostname. In the Cloudflare dashboard: **Workers & Pages → gsc-mcp → Settings →
Domains & Routes → Add custom domain**, and enter `gsc.noordev.net`. Cloudflare issues the
certificate and updates DNS. Do this after the Coolify container is stopped, or move the record in
one step — both cannot own the hostname at once.

## Configuration

Secrets (`wrangler secret put <NAME>`):

| Name | Required | Description |
|---|---|---|
| `GSC_KEY_JSON` | yes | Service account JSON key, verbatim |
| `MCP_AUTH_TOKEN` | no | When set, every MCP request must send `Authorization: Bearer <token>` |

Vars (in `wrangler.jsonc`):

| Name | Default | Description |
|---|---|---|
| `GSC_DATA_STATE` | `all` | `all` matches the GSC dashboard; `final` uses confirmed data only (2–3 day lag) |
| `GSC_ALLOW_DESTRUCTIVE` | `false` | `true` enables `add_site`, `delete_site` and `delete_sitemap` |

`GSC_SKIP_OAUTH` and `GSC_CREDENTIALS_PATH` are gone — there is no browser OAuth flow and no
filesystem, so the Worker is always in service-account mode.

## Connecting a client

```json
{
  "mcpServers": {
    "gsc": {
      "type": "http",
      "url": "https://gsc.noordev.net/mcp",
      "headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }
    }
  }
}
```

Drop the `headers` block if you did not set `MCP_AUTH_TOKEN`. For a client that only speaks the
older transport, use `"url": "https://gsc.noordev.net/sse"` with `"type": "sse"`.

## Develop and test

```bash
npm run dev        # wrangler dev on http://localhost:8787
npm test           # 79 tests, run inside workerd
npm run typecheck
```

Tests run in the real Workers runtime via `@cloudflare/vitest-pool-workers`, so the RS256 signing,
the Durable Object and the router are exercised as they are in production. No credentials needed —
each test generates a throwaway RSA key and stubs `fetch`.

Verify a deployment:

```bash
curl https://gsc.noordev.net/health

curl -X POST https://gsc.noordev.net/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  -H 'Authorization: Bearer <MCP_AUTH_TOKEN>' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Layout

```
src/google-auth.ts   Service account JWT → OAuth2 access token, cached per isolate
src/gsc.ts           Search Console REST client and error mapping
src/tools.ts         The 20 MCP tools
src/mcp.ts           JSON-RPC / MCP method dispatch
src/helpers.ts       Date, rounding and formatting helpers
src/index.ts         Router, auth, CORS, both transports, SseSession Durable Object
```
