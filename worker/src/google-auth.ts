/**
 * Service account authentication for Cloudflare Workers.
 *
 * The Python server used google-auth, which cannot run on Workers. This mints the
 * same OAuth2 access token by signing a JWT assertion with WebCrypto (RS256) and
 * exchanging it at Google's token endpoint.
 */

export const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters";

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
/** Refresh this many seconds before the token actually expires. */
const EXPIRY_SKEW_SECONDS = 60;

export interface ServiceAccountKey {
  type?: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
  project_id?: string;
}

interface CachedToken {
  accessToken: string;
  /** Unix seconds. */
  expiresAt: number;
}

/**
 * Access tokens are cached per isolate. Workers reuse isolates across requests,
 * so warm invocations skip the token exchange entirely.
 */
const tokenCache = new Map<string, CachedToken>();
const keyCache = new Map<string, CryptoKey>();

export function parseServiceAccountKey(raw: string | undefined): ServiceAccountKey {
  if (!raw || !raw.trim()) {
    throw new Error(
      "GSC_KEY_JSON is not set. Add the service account JSON key as a secret: " +
        "`wrangler secret put GSC_KEY_JSON`.",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("GSC_KEY_JSON is not valid JSON. Paste the service account key file verbatim.");
  }

  const key = parsed as ServiceAccountKey;
  if (!key || typeof key !== "object" || !key.client_email || !key.private_key) {
    throw new Error(
      "GSC_KEY_JSON is missing 'client_email' or 'private_key'. " +
        "It must be a service account key, not an OAuth client secrets file.",
    );
  }
  return key;
}

function base64UrlEncode(bytes: ArrayBuffer | Uint8Array | string): string {
  let binary: string;
  if (typeof bytes === "string") {
    binary = String.fromCharCode(...new TextEncoder().encode(bytes));
  } else {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    binary = "";
    // Chunked to stay well clear of the argument-count limit on large inputs.
    for (let i = 0; i < view.length; i += 0x8000) {
      binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
    }
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode a PKCS#8 PEM body into the DER bytes WebCrypto wants. */
function pemToDer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  if (!body) {
    throw new Error("The 'private_key' in GSC_KEY_JSON is empty or malformed.");
  }
  const binary = atob(body);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) der[i] = binary.charCodeAt(i);
  return der.buffer;
}

async function importSigningKey(key: ServiceAccountKey): Promise<CryptoKey> {
  const cached = keyCache.get(key.client_email);
  if (cached) return cached;

  // Secrets set through the dashboard sometimes arrive with literal "\n" sequences.
  const pem = key.private_key.includes("\\n")
    ? key.private_key.replace(/\\n/g, "\n")
    : key.private_key;

  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(pem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  keyCache.set(key.client_email, cryptoKey);
  return cryptoKey;
}

/**
 * Returns a valid OAuth2 access token for the service account, minting a new one
 * only when the cached token is missing or about to expire.
 */
export async function getAccessToken(
  key: ServiceAccountKey,
  scope: string = GSC_SCOPE,
): Promise<string> {
  const cacheKey = `${key.client_email}|${scope}`;
  const now = Math.floor(Date.now() / 1000);

  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt - EXPIRY_SKEW_SECONDS > now) {
    return cached.accessToken;
  }

  const tokenUri = key.token_uri || TOKEN_ENDPOINT;
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: key.client_email,
    scope,
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  };

  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(claims),
  )}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    await importSigningKey(key),
    new TextEncoder().encode(signingInput),
  );
  const assertion = `${signingInput}.${base64UrlEncode(signature)}`;

  const response = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });

  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `Google rejected the service account credentials (HTTP ${response.status}): ${body}`,
    );
  }

  let payload: { access_token?: string; expires_in?: number };
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error(`Unexpected token endpoint response: ${body}`);
  }
  if (!payload.access_token) {
    throw new Error(`Token endpoint returned no access_token: ${body}`);
  }

  tokenCache.set(cacheKey, {
    accessToken: payload.access_token,
    expiresAt: now + (payload.expires_in ?? 3600),
  });
  return payload.access_token;
}

/** Test seam — drops cached tokens and imported keys. */
export function _resetAuthCaches(): void {
  tokenCache.clear();
  keyCache.clear();
}
