import { afterEach, describe, expect, it } from "vitest";
import { _resetAuthCaches, getAccessToken, parseServiceAccountKey } from "../src/google-auth";
import { installFetchMock, makeServiceAccountKey, tokenResponse, type FetchMock } from "./fixtures";

let mock: FetchMock | null = null;

afterEach(() => {
  mock?.restore();
  mock = null;
  _resetAuthCaches();
});

function base64UrlDecode(segment: string): string {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
  return atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

describe("parseServiceAccountKey", () => {
  it("explains how to set the secret when it is missing", () => {
    expect(() => parseServiceAccountKey(undefined)).toThrow(/GSC_KEY_JSON is not set/);
    expect(() => parseServiceAccountKey("   ")).toThrow(/GSC_KEY_JSON is not set/);
  });

  it("rejects malformed JSON and non-service-account files", () => {
    expect(() => parseServiceAccountKey("{nope")).toThrow(/not valid JSON/);
    expect(() => parseServiceAccountKey(JSON.stringify({ installed: {} }))).toThrow(
      /missing 'client_email' or 'private_key'/,
    );
  });
});

describe("getAccessToken", () => {
  it("signs a verifiable RS256 assertion and returns the token", async () => {
    const { serviceAccountJson, publicKey, clientEmail } = await makeServiceAccountKey();
    const key = parseServiceAccountKey(serviceAccountJson);

    mock = installFetchMock(() => tokenResponse("ya29.test-token"));
    expect(await getAccessToken(key)).toBe("ya29.test-token");

    expect(mock.calls).toHaveLength(1);
    const call = mock.calls[0];
    expect(call.url).toBe("https://oauth2.googleapis.com/token");
    expect(call.method).toBe("POST");

    const form = new URLSearchParams(call.body ?? "");
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");

    const [header, claims, signature] = (form.get("assertion") ?? "").split(".");
    expect(JSON.parse(base64UrlDecode(header))).toEqual({ alg: "RS256", typ: "JWT" });

    const decodedClaims = JSON.parse(base64UrlDecode(claims));
    expect(decodedClaims.iss).toBe(clientEmail);
    expect(decodedClaims.scope).toBe("https://www.googleapis.com/auth/webmasters");
    expect(decodedClaims.aud).toBe("https://oauth2.googleapis.com/token");
    expect(decodedClaims.exp - decodedClaims.iat).toBe(3600);

    const signatureBinary = base64UrlDecode(signature);
    const signatureBytes = new Uint8Array(signatureBinary.length);
    for (let i = 0; i < signatureBinary.length; i++) {
      signatureBytes[i] = signatureBinary.charCodeAt(i);
    }
    expect(
      await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        publicKey,
        signatureBytes,
        new TextEncoder().encode(`${header}.${claims}`),
      ),
    ).toBe(true);
  });

  it("accepts a key whose newlines arrived escaped", async () => {
    const { serviceAccountJson } = await makeServiceAccountKey("escaped@example.iam.gserviceaccount.com");
    const parsed = JSON.parse(serviceAccountJson) as { private_key: string };
    parsed.private_key = parsed.private_key.replace(/\n/g, "\\n");

    mock = installFetchMock(() => tokenResponse("escaped-ok"));
    expect(await getAccessToken(parseServiceAccountKey(JSON.stringify(parsed)))).toBe("escaped-ok");
  });

  it("reuses a cached token instead of minting a new one", async () => {
    const { serviceAccountJson } = await makeServiceAccountKey("cache@example.iam.gserviceaccount.com");
    const key = parseServiceAccountKey(serviceAccountJson);

    let exchanges = 0;
    mock = installFetchMock(() => {
      exchanges += 1;
      return tokenResponse(`token-${exchanges}`);
    });

    expect(await getAccessToken(key)).toBe("token-1");
    expect(await getAccessToken(key)).toBe("token-1");
    expect(exchanges).toBe(1);
  });

  it("mints a fresh token once the cached one is inside the expiry skew", async () => {
    const { serviceAccountJson } = await makeServiceAccountKey("skew@example.iam.gserviceaccount.com");
    const key = parseServiceAccountKey(serviceAccountJson);

    let exchanges = 0;
    mock = installFetchMock(() => {
      exchanges += 1;
      // 30s is inside the 60s refresh skew, so this token is never reused.
      return tokenResponse(`token-${exchanges}`, 30);
    });

    expect(await getAccessToken(key)).toBe("token-1");
    expect(await getAccessToken(key)).toBe("token-2");
    expect(exchanges).toBe(2);
  });

  it("surfaces a rejection from Google's token endpoint", async () => {
    const { serviceAccountJson } = await makeServiceAccountKey("bad@example.iam.gserviceaccount.com");
    const key = parseServiceAccountKey(serviceAccountJson);

    mock = installFetchMock(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    await expect(getAccessToken(key)).rejects.toThrow(/HTTP 400/);
  });
});
