import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  authorizeUrl,
  clientId,
  codeOf,
  discover,
  exchange,
  OAuthError,
  refresh,
  revoke,
  secret,
} from "./oauth.ts";
import type { Credentials, Store } from "./store.ts";

// npx @resnitch/mcp login and logout, and the access token the server sends.
// Authorization code with PKCE in the browser, the code coming back to a
// loopback port (RFC 8252), as gh, gcloud and Claude Code sign in.

type Fetch = typeof globalThis.fetch;

export type AuthDeps = {
  apiUrl: string;
  store: Store;
  fetch?: Fetch;
  /** Opens a URL in the browser; the platform's opener by default. */
  open?: (url: string) => void;
  log?: (line: string) => void;
  timeoutMs?: number;
};

const callbackPath = "/callback";
// Refreshed this long before it expires, so a request never races it.
const earlyMs = 60_000;

/** Opens url with the platform's opener, as an argument and without a shell. */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
  let command = ["xdg-open"];
  if (platform === "darwin") {
    command = ["open"];
  } else if (platform === "win32") {
    command = ["rundll32", "url.dll,FileProtocolHandler"];
  }
  const [file = "xdg-open", ...args] = command;
  const child = spawn(file, [...args, url], { stdio: "ignore", detached: true });
  // The URL is printed as well, for a machine without a browser.
  child.on("error", () => undefined);
  child.unref();
}

/**
 * Listens on an ephemeral port of 127.0.0.1 for the browser coming back with
 * state. Requests with another state are answered and ignored, so a page
 * that guesses the port cannot end the sign-in.
 */
async function listen(state: string, timeoutMs: number) {
  const { promise: result, resolve, reject } = Promise.withResolvers<URLSearchParams>();
  const timer = setTimeout(() => {
    reject(new Error("Timed out waiting for the sign-in in the browser."));
  }, timeoutMs);
  // Handled where it is awaited; this keeps an early failure from leaving it unhandled.
  result.catch(() => undefined);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const ours = req.method === "GET" && url.pathname === callbackPath;
    if (!ours || url.searchParams.get("state") !== state) {
      res.writeHead(ours ? 400 : 404, { "content-type": "text/plain; charset=utf-8" });
      res.end(ours ? "This sign-in was not started by this terminal.\n" : "Not found\n");
      return;
    }
    const failed = url.searchParams.has("error");
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end(
      failed
        ? "Sign-in did not complete. Go back to the terminal.\n"
        : "Signed in to Resnitch. You can close this tab.\n",
    );
    resolve(url.searchParams);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    redirectUri: `http://127.0.0.1:${String(port)}${callbackPath}`,
    result,
    close: () =>
      new Promise<void>((resolve) => {
        clearTimeout(timer);
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

export async function login(deps: AuthDeps): Promise<void> {
  const fetch = deps.fetch ?? globalThis.fetch;
  const log =
    deps.log ??
    ((line: string) => {
      console.error(line);
    });
  const meta = await discover(fetch, deps.apiUrl);
  const state = secret();
  const verifier = secret();
  const callback = await listen(state, deps.timeoutMs ?? 5 * 60_000);
  try {
    const client = await clientId(fetch, meta);
    const url = authorizeUrl(meta, {
      clientId: client,
      redirectUri: callback.redirectUri,
      verifier,
      state,
    });
    log(
      `Opening the browser to sign in to ${deps.apiUrl}. If it does not open, visit:\n\n  ${url}\n`,
    );
    (deps.open ?? openBrowser)(url);
    const code = codeOf(meta, await callback.result);
    const tokens = await exchange(fetch, meta, {
      clientId: client,
      code,
      verifier,
      redirectUri: callback.redirectUri,
    });
    const previous = await deps.store.withLock(deps.apiUrl, async () => {
      const old = await deps.store.load(deps.apiUrl);
      await deps.store.save(deps.apiUrl, { clientId: client, ...tokens });
      return old;
    });
    // The sign-in this one replaces would stay among the connected apps.
    if (previous) {
      await revoke(fetch, meta, {
        clientId: previous.clientId,
        token: previous.refreshToken,
      }).catch(() => undefined);
    }
    log(`Signed in. The sign-in is kept in ${deps.store.vaultName}.`);
  } finally {
    await callback.close();
  }
}

export async function logout(deps: AuthDeps): Promise<void> {
  const fetch = deps.fetch ?? globalThis.fetch;
  const log =
    deps.log ??
    ((line: string) => {
      console.error(line);
    });
  const saved = await deps.store.load(deps.apiUrl);
  if (!saved) {
    log(`Not signed in to ${deps.apiUrl}.`);
    return;
  }
  let failure: unknown;
  try {
    const meta = await discover(fetch, deps.apiUrl);
    await revoke(fetch, meta, { clientId: saved.clientId, token: saved.refreshToken });
  } catch (error) {
    failure = error;
  }
  await deps.store.clear(deps.apiUrl);
  if (failure !== undefined) {
    throw new Error(
      `Signed out here, but ${deps.apiUrl} did not revoke the sign-in (${(failure as Error).message}). Remove it under connected apps in the Resnitch app.`,
    );
  }
  log(`Signed out of ${deps.apiUrl}.`);
}

const signInAgain = "Run `npx @resnitch/mcp login` to sign in again.";

/**
 * The access token of the stored sign-in, refreshed when it is about to
 * expire; undefined when nobody signed in. Refreshes take the store's lock
 * and read the newest refresh token, since the API rotates them and revokes
 * the grant when a replaced one comes back.
 */
export function storedToken(deps: AuthDeps): () => Promise<string | undefined> {
  const fetch = deps.fetch ?? globalThis.fetch;
  const fresh = (c: Credentials) => c.expiresAt - earlyMs > Date.now();
  let cached: Credentials | undefined;
  let pending: Promise<string | undefined> | undefined;

  async function renew(): Promise<string | undefined> {
    return deps.store.withLock(deps.apiUrl, async () => {
      let saved = await deps.store.load(deps.apiUrl);
      if (saved && !fresh(saved)) {
        const meta = await discover(fetch, deps.apiUrl);
        try {
          const tokens = await refresh(fetch, meta, saved);
          saved = { clientId: saved.clientId, ...tokens };
        } catch (error) {
          if (error instanceof OAuthError && error.code === "invalid_grant") {
            throw new Error(`Your Resnitch sign-in was revoked or has expired. ${signInAgain}`);
          }
          throw error;
        }
        await deps.store.save(deps.apiUrl, saved);
      }
      cached = saved;
      return saved?.accessToken;
    });
  }

  return () => {
    if (cached && fresh(cached)) {
      return Promise.resolve(cached.accessToken);
    }
    pending ??= renew().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

/** RESNITCH_TOKEN when it is set, for scripts and CI; else the stored sign-in. */
export function apiToken(
  token: string | undefined,
  deps: AuthDeps,
): string | (() => Promise<string | undefined>) {
  return token ?? storedToken(deps);
}
