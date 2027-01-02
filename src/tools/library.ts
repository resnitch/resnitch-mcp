import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { type Api, ApiError, type LibraryEntry, listingType } from "../api.ts";
import { paidError } from "../installer.ts";
import { json, untrusted } from "../result.ts";
import { listingRef } from "./catalog.ts";

export function registerLibraryTools(server: McpServer, api: Api): void {
  server.registerTool(
    "my_library",
    {
      title: "List my Resnitch library",
      description:
        "List the listings in the user's library (claimed or bought), with the newest approved version of each. Needs a sign-in (`npx @resnitch/mcp login`) or RESNITCH_TOKEN with library:read.",
      inputSchema: z.object({
        q: z.string().max(200).optional().describe("Words to search titles and summaries for"),
        type: listingType.optional(),
        origin: z.enum(["curated", "seller"]).optional(),
        sort: z.enum(["-claimed_at", "title"]).optional().describe("Default: newest first"),
        limit: z.number().int().min(1).max(50).optional().describe("Default 20"),
        offset: z.number().int().min(0).max(10_000).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      const page = await api.library(args);
      return json({
        notice: untrusted,
        total: page.total ?? null,
        next_offset: page.hasMore ? page.offset + page.items.length : null,
        results: page.items.map(entry),
      });
    },
  );

  server.registerTool(
    "claim",
    {
      title: "Add a free Resnitch listing to my library",
      description:
        "Add a free listing to the user's library without installing it. Claiming a listing already in the library changes nothing. Paid listings cannot be bought here. Needs a sign-in (`npx @resnitch/mcp login`) or RESNITCH_TOKEN with library:write.",
      inputSchema: z.object(listingRef),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ handle, slug }) => {
      const claimed = await api.claim(handle, slug).catch((error: unknown) => {
        throw error instanceof ApiError && error.code === "purchase_required"
          ? paidError(`${handle}/${slug}`)
          : error;
      });
      return json({ notice: untrusted, entry: entry(claimed) });
    },
  );
}

// A listing with an edit in review, or taken down, shows only what identifies
// it (resnitch-api#59): its text fields are null then.
function entry(item: LibraryEntry) {
  const listing = item.listing;
  return {
    entry_id: item.id,
    handle: listing.seller.handle,
    slug: listing.slug,
    title: listing.title ?? null,
    summary: listing.summary ?? null,
    type: listing.type,
    badges: listing.badges ?? [],
    price_idr: listing.price_idr ?? null,
    origin: listing.origin,
    source: item.source,
    claimed_at: item.claimed_at,
    latest: item.latest_version?.semver ?? null,
    installs_from: item.install?.kind ?? null,
  };
}
