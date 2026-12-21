import { createHash } from "node:crypto";
import { readCapped } from "./http.ts";
import { zipLimits } from "./zip.ts";

const timeoutMs = 120_000;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Fetches the zip at a presigned download URL, without the token, and checks
 * its size and sha256 before returning it.
 */
export async function fetchArtifact(
  doFetch: typeof globalThis.fetch,
  apiUrl: string,
  url: string,
  sha256: string,
): Promise<Buffer> {
  const target = new URL(url);
  // A presigned URL is https; http only to a loopback host while the API itself is local.
  const local = apiUrl.startsWith("http:") && loopbackHosts.has(target.hostname);
  if (target.protocol !== "https:" && !(target.protocol === "http:" && local)) {
    throw new Error("The download URL is not https; nothing was downloaded");
  }
  let response: Response;
  try {
    response = await doFetch(target, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new Error(`The download failed: ${(error as Error).message}`);
  }
  if (!response.ok || response.body === null) {
    throw new Error(`The download failed with HTTP ${String(response.status)}`);
  }
  const data = await readCapped(response.body, zipLimits.zipBytes, "The download");
  const actual = createHash("sha256").update(data).digest("hex");
  if (actual !== sha256) {
    throw new Error(`The download's sha256 is ${actual}, not ${sha256}: nothing was installed`);
  }
  return data;
}
