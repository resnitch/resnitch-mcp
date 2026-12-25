import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import { readCapped } from "../http.ts";

// The client side of the API's OAuth 2.1 authorization server
// (resnitch-api#261). Every endpoint must be on the API's own origin, so the
// tokens never leave it.

/** The CLI's Client ID Metadata Document, hosted by the landing site. */
export const clientMetadataUrl = "https://resnitch.com/oauth/mcp-cli.json";
/** The redirect URI the CLI registers; any loopback port matches it (RFC 8252 7.3). */
export const registeredRedirect = "http://127.0.0.1/callback";
/** The server never uses profile:read. */
export const scope = "library:read library:write";

const metadataSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string().optional(),
  revocation_endpoint: z.string().optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  client_id_metadata_document_supported: z.boolean().optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
});
export type Metadata = z.infer<typeof metadataSchema>;

const tokenSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1),
});
const registered = z.object({ client_id: z.string().min(1) });
const oauthError = z.object({ error: z.string(), error_description: z.string().optional() });

export type Tokens = { accessToken: string; refreshToken: string; expiresAt: number };
type Fetch = typeof globalThis.fetch;

/** An OAuth error response, such as invalid_grant. */
export class OAuthError extends Error {
  readonly code: string;

  constructor(code: string, description: string | undefined) {
    super(description ? `${clean(code)}: ${clean(description)}` : clean(code));
    this.name = "OAuthError";
    this.code = code;
  }
}

/** Text from the server, without control characters that could rewrite the terminal. */
export function clean(text: string): string {
  return text.replace(/\p{Cc}/gu, " ").slice(0, 300);
}

const timeoutMs = 20_000;
const maxBytes = 64 << 10;

async function send(fetch: Fetch, url: string, body?: URLSearchParams | object) {
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": `resnitch-mcp/${pkg.version}`,
  };
  const init: RequestInit = {
    method: "GET",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body instanceof URLSearchParams) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    Object.assign(init, { method: "POST", body: body.toString() });
  } else if (body) {
    headers["content-type"] = "application/json";
    Object.assign(init, { method: "POST", body: JSON.stringify(body) });
  }
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw new Error(`Cannot reach ${new URL(url).origin}: ${(error as Error).message}`);
  }
  const raw = await readCapped(response.body, maxBytes, "The sign-in response");
  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    json = undefined;
  }
  if (!response.ok) {
    const error = oauthError.safeParse(json);
    if (error.success) {
      throw new OAuthError(error.data.error, error.data.error_description);
    }
    throw new Error(`${new URL(url).origin} answered HTTP ${String(response.status)}`);
  }
  return json;
}

function valid<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new Error(`${what} is not what the Resnitch API sends; refusing to use it.`);
  }
  return parsed.data;
}

/**
 * The authorization server metadata (RFC 8414) of the API at apiUrl. Refuses
 * an issuer or endpoint on another origin, and a server without S256.
 */
export async function discover(fetch: Fetch, apiUrl: string): Promise<Metadata> {
  let body: unknown;
  try {
    body = await send(fetch, `${apiUrl}/.well-known/oauth-authorization-server`);
  } catch (error) {
    if (error instanceof Error && error.message.endsWith("HTTP 404")) {
      throw new Error(
        `${apiUrl} does not offer browser sign-in yet (resnitch-api#261); set RESNITCH_TOKEN instead.`,
      );
    }
    throw error;
  }
  const meta = valid(metadataSchema, body, `The sign-in metadata of ${apiUrl}`);
  const endpoints = [
    meta.authorization_endpoint,
    meta.token_endpoint,
    meta.registration_endpoint,
    meta.revocation_endpoint,
  ];
  if (meta.issuer !== apiUrl || endpoints.some((e) => e !== undefined && origin(e) !== apiUrl)) {
    throw new Error(`The sign-in metadata of ${apiUrl} names another origin; refusing to use it.`);
  }
  if (!meta.code_challenge_methods_supported?.includes("S256")) {
    throw new Error(`${apiUrl} does not support PKCE with S256; refusing to sign in.`);
  }
  return meta;
}

function origin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/**
 * The client_id to sign in with: the metadata document when the server
 * fetches them, else a client registered now (RFC 7591), as the MCP
 * authorization spec orders them.
 */
export async function clientId(fetch: Fetch, meta: Metadata): Promise<string> {
  if (meta.client_id_metadata_document_supported === true) {
    return clientMetadataUrl;
  }
  if (meta.registration_endpoint === undefined) {
    throw new Error(`${meta.issuer} offers no way to identify this client; set RESNITCH_TOKEN.`);
  }
  const body = await send(fetch, meta.registration_endpoint, {
    client_name: "Resnitch MCP",
    redirect_uris: [registeredRedirect],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  return valid(registered, body, "The client registration").client_id;
}

/** A random value for state or a PKCE verifier: 32 bytes, base64url. */
export function secret(): string {
  return randomBytes(32).toString("base64url");
}

export function challenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function authorizeUrl(
  meta: Metadata,
  p: { clientId: string; redirectUri: string; verifier: string; state: string },
): string {
  const url = new URL(meta.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    code_challenge: challenge(p.verifier),
    code_challenge_method: "S256",
    state: p.state,
    scope,
    resource: meta.issuer,
  }).toString();
  return url.toString();
}

/** The code of an authorization response whose state already matched. */
export function codeOf(meta: Metadata, params: URLSearchParams): string {
  const iss = params.get("iss");
  // RFC 9207: a response without the issuer the server promised, or with
  // another one, may come from a mix-up attack.
  if (iss !== null ? iss !== meta.issuer : meta.authorization_response_iss_parameter_supported) {
    throw new Error("The sign-in response did not come from the Resnitch API; try again.");
  }
  const error = params.get("error");
  if (error === "access_denied") {
    throw new Error("Sign-in was denied in the browser.");
  }
  if (error !== null) {
    throw new OAuthError(error, params.get("error_description") ?? undefined);
  }
  const code = params.get("code");
  if (!code) {
    throw new Error("The sign-in response has no code; try again.");
  }
  return code;
}

async function token(fetch: Fetch, meta: Metadata, form: Record<string, string>): Promise<Tokens> {
  const body = valid(
    tokenSchema,
    await send(fetch, meta.token_endpoint, new URLSearchParams({ ...form, resource: meta.issuer })),
    "The token response",
  );
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: Date.now() + body.expires_in * 1000,
  };
}

export function exchange(
  fetch: Fetch,
  meta: Metadata,
  p: { clientId: string; code: string; verifier: string; redirectUri: string },
): Promise<Tokens> {
  return token(fetch, meta, {
    grant_type: "authorization_code",
    client_id: p.clientId,
    code: p.code,
    code_verifier: p.verifier,
    redirect_uri: p.redirectUri,
  });
}

export function refresh(
  fetch: Fetch,
  meta: Metadata,
  p: { clientId: string; refreshToken: string },
): Promise<Tokens> {
  return token(fetch, meta, {
    grant_type: "refresh_token",
    client_id: p.clientId,
    refresh_token: p.refreshToken,
  });
}

/** Revokes the grant of a token (RFC 7009). */
export async function revoke(
  fetch: Fetch,
  meta: Metadata,
  p: { clientId: string; token: string },
): Promise<void> {
  if (meta.revocation_endpoint === undefined) {
    throw new Error(`${meta.issuer} offers no revocation endpoint`);
  }
  await send(
    fetch,
    meta.revocation_endpoint,
    new URLSearchParams({
      token: p.token,
      token_type_hint: "refresh_token",
      client_id: p.clientId,
    }),
  );
}
