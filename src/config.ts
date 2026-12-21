import { homedir } from "node:os";

export type Config = {
  /** The API origin, without a trailing slash. */
  apiUrl: string;
  /** A personal access token, or undefined when RESNITCH_TOKEN is not set. */
  token: string | undefined;
  /** The user's home folder; installs for the user go under it. */
  home: string;
  /** The folder the client started the server in; the default project folder. */
  cwd: string;
};

const defaultApiUrl = "https://api.resnitch.com";
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
// rsn_pat_ and 32 random bytes in base64url (resnitch-api docs/AUTHENTICATION.md).
const tokenPattern = /^rsn_pat_[\w-]{43}$/;

/** Reads the environment once at startup; throws with a message for the user. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    apiUrl: apiUrl(env.RESNITCH_API_URL ?? defaultApiUrl),
    token: token(env.RESNITCH_TOKEN),
    home: homedir(),
    cwd: process.cwd(),
  };
}

function apiUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`RESNITCH_API_URL is not a URL: ${raw}`);
  }
  // The token travels to this origin, so never over plain HTTP to another machine.
  const secure =
    url.protocol === "https:" || (url.protocol === "http:" && loopbackHosts.has(url.hostname));
  if (!secure || `${url.origin}/` !== url.href) {
    throw new Error(
      "RESNITCH_API_URL must be an https:// origin such as https://api.resnitch.com (http:// only for localhost)",
    );
  }
  return url.origin;
}

function token(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (!tokenPattern.test(raw)) {
    throw new Error("RESNITCH_TOKEN is not a Resnitch personal access token (rsn_pat_...)");
  }
  return raw;
}
