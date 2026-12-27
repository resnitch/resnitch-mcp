import * as z from "zod";
import pkg from "../package.json" with { type: "json" };
import { fetchArtifact } from "./download.ts";
import { readCapped } from "./http.ts";

// Every call to the Resnitch API goes through this module. Responses are parsed
// with zod before use; anything else in them is dropped.

const listingTypes = ["skill", "mcp_package", "mcp_remote", "plugin"] as const;
export const listingType = z.enum(listingTypes);

const attribution = z.object({
  author_name: z.string(),
  author_url: z.string().nullish(),
  source_url: z.string(),
  homepage_url: z.string().nullish(),
  license: z.string().nullish(),
});

export const listing = z.object({
  id: z.string(),
  type: z.string(),
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
  body_md: z.string().optional(),
  category: z.string(),
  tags: z.array(z.string()).nullish(),
  price_idr: z.number(),
  origin: z.string(),
  badges: z.array(z.string()).optional(),
  attribution: attribution.nullish(),
  seller: z.object({ handle: z.string(), display_name: z.string().optional() }),
  updated_at: z.string().optional(),
});
export type Listing = z.infer<typeof listing>;

export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

// How to install a library entry (resnitch-api#59): upstream for curated
// listings, artifact for the newest approved version of a seller listing.
// An unknown kind from a newer API reads as null: nothing to install here.
const installDescriptor = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("upstream"),
      source_url: z.string(),
      hints: z.record(z.string(), z.unknown()).optional(),
    }),
    z.object({ kind: z.literal("artifact"), version_id: z.string(), sha256: sha256Hex }),
  ])
  .nullable()
  .catch(null);

export const libraryEntry = z.object({
  id: z.string(),
  source: z.string(),
  claimed_at: z.string(),
  // The public listing, or only what identifies it while an edit awaits review
  // or after a takedown: owners never see unreviewed or removed content.
  listing: listing
    .partial()
    .required({ id: true, type: true, slug: true, origin: true, seller: true }),
  // changelog and scan came with resnitch-api#272; older APIs leave them out.
  // They only inform the user, so a value this tool cannot read is left out
  // too: null keeps the API's meaning, no changelog or no finished scan.
  // result stays a string, so a value a newer API adds still reaches the user.
  latest_version: z
    .object({
      id: z.string(),
      semver: z.string(),
      sha256: sha256Hex,
      created_at: z.string(),
      changelog: z.string().nullish().catch(undefined),
      scan: z.object({ result: z.string(), scanned_at: z.string() }).nullish().catch(undefined),
    })
    .nullable(),
  install: installDescriptor,
});
export type LibraryEntry = z.infer<typeof libraryEntry>;

const download = z.object({
  url: z.string(),
  sha256: sha256Hex,
  semver: z.string(),
  version_id: z.string(),
});
export type Download = z.infer<typeof download>;

const envelope = z.object({
  message: z.string().optional(),
  data: z.unknown(),
  meta: z.unknown().optional(),
  errors: z.unknown().optional(),
});

// The list contract of resnitch-api#80, and the older shape it replaces, which
// production serves until #80 is deployed.
const listMeta = z.object({
  pagination: z.object({
    limit: z.number(),
    offset: z.number(),
    total: z.number(),
    has_more: z.boolean(),
  }),
});
const oldPage = z.object({
  items: z.array(z.unknown()),
  limit: z.number(),
  offset: z.number(),
  has_more: z.boolean(),
});

export type Page<T> = { items: T[]; total: number | undefined; offset: number; hasMore: boolean };

/** An HTTP error from the API, with its safe-to-show message. */
export class ApiError extends Error {
  readonly status: number;
  /** The `errors.error` code some 4xx responses carry, such as purchase_required. */
  readonly code: string | undefined;

  constructor(status: number, message: string, code: string | undefined) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }

  /** The API answered that the route does not exist: it is older than this tool. */
  get routeMissing(): boolean {
    return this.status === 404 && this.message === "Route not found";
  }
}

export type ApiOptions = {
  apiUrl: string;
  /** A personal access token, or the stored sign-in's (see auth/login.ts). */
  token: string | undefined | (() => Promise<string | undefined>);
  fetch?: typeof globalThis.fetch;
};

type Query = Record<string, string | number | undefined>;

const timeoutMs = 20_000;
// A page of 50 listings is far below this; anything larger is not the API.
const maxResponseBytes = 4 << 20;
const pageSize = 50;
const maxOffset = 10_000;

export function createApi(options: ApiOptions) {
  const doFetch = options.fetch ?? globalThis.fetch;

  async function call(method: string, path: string, query: Query, auth: boolean) {
    const url = new URL(`${options.apiUrl}/api/v1${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": `resnitch-mcp/${pkg.version}`,
    };
    if (auth) {
      headers.authorization = `Bearer ${await bearer(options.token)}`;
    }
    let response: Response;
    try {
      // The API never redirects; following one could carry the token elsewhere.
      response = await doFetch(url, {
        method,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Error(`Cannot reach ${options.apiUrl}: ${(error as Error).message}`);
    }
    const raw = await readCapped(response.body, maxResponseBytes, "The API response");
    const body = envelope.safeParse(parseJson(raw));
    if (!response.ok) {
      const error = apiError(response.status, body.success ? body.data : undefined);
      // Every route that needs a token comes from resnitch-api#59.
      if (auth && error.routeMissing) {
        throw new Error(
          `${options.apiUrl} does not offer the library yet (resnitch-api#59), so this tool is not available there.`,
        );
      }
      throw error;
    }
    if (!body.success) {
      throw new Error(`Unexpected response from ${method} ${path}`);
    }
    return body.data;
  }

  return {
    async searchListings(query: Query): Promise<Page<Listing>> {
      const body = await call("GET", "/listings", query, false);
      return page(body, listing);
    },
    async getListing(handle: string, slug: string): Promise<Listing> {
      const body = await call("GET", `/listings/${seg(handle)}/${seg(slug)}`, {}, false);
      return listing.parse(body.data);
    },
    async library(query: Query): Promise<Page<LibraryEntry>> {
      const body = await call("GET", "/library", query, true);
      return page(body, libraryEntry);
    },
    /** Adds a free listing to the library; returns the new or existing entry. */
    async claim(handle: string, slug: string): Promise<LibraryEntry> {
      const body = await call("POST", `/listings/${seg(handle)}/${seg(slug)}/claim`, {}, true);
      return libraryEntry.parse(body.data);
    },
    /** A short-lived URL for one version's canonical zip. */
    async download(entryId: string, versionId: string): Promise<Download> {
      const body = await call(
        "GET",
        `/library/${seg(entryId)}/versions/${seg(versionId)}/download`,
        {},
        true,
      );
      return download.parse(body.data);
    },
    /** The zip at a download URL, checked against sha256 (see download.ts). */
    fetchArtifact(url: string, sha256: string): Promise<Buffer> {
      return fetchArtifact(doFetch, options.apiUrl, url, sha256);
    },
    /** Every library entry, page by page. */
    async allLibrary(): Promise<LibraryEntry[]> {
      // ponytail: reads the whole library to find a few entries; an entry or
      // listing filter on GET /library would make this one request.
      const entries: LibraryEntry[] = [];
      for (let offset = 0; offset <= maxOffset; offset += pageSize) {
        const page = await this.library({ limit: pageSize, offset });
        entries.push(...page.items);
        if (!page.hasMore) {
          break;
        }
      }
      return entries;
    },
  };
}

export type Api = ReturnType<typeof createApi>;

async function bearer(token: ApiOptions["token"]): Promise<string> {
  const value = typeof token === "function" ? await token() : token;
  if (value === undefined) {
    throw new Error(
      "This needs you to sign in to Resnitch: run `npx @resnitch/mcp login`, or set RESNITCH_TOKEN in the MCP server's configuration",
    );
  }
  return value;
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return undefined;
  }
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

function page<T>(body: z.infer<typeof envelope>, item: z.ZodType<T>): Page<T> {
  const meta = listMeta.safeParse(body.meta);
  if (meta.success && Array.isArray(body.data)) {
    const p = meta.data.pagination;
    return {
      items: z.array(item).parse(body.data),
      total: p.total,
      offset: p.offset,
      hasMore: p.has_more,
    };
  }
  const old = oldPage.parse(body.data);
  return {
    items: z.array(item).parse(old.items),
    total: undefined,
    offset: old.offset,
    hasMore: old.has_more,
  };
}

const errorCode = z.object({ error: z.string() });

function apiError(status: number, body: z.infer<typeof envelope> | undefined): ApiError {
  const code = errorCode.safeParse(body?.errors);
  let message = body?.message ?? `HTTP ${String(status)}`;
  if (status === 401) {
    message =
      "The API refused the token: it is unknown, revoked or expired. Run `npx @resnitch/mcp login`, or create a new RESNITCH_TOKEN.";
  } else if (status === 429) {
    message = "The Resnitch API is rate limiting these requests; try again in a minute.";
  } else if (status >= 500) {
    message = `The Resnitch API failed (HTTP ${String(status)}); try again later.`;
  }
  return new ApiError(status, message, code.success ? code.data.error : undefined);
}
