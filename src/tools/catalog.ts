import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { type Api, type Listing, listingType } from "../api.ts";
import { json, untrusted } from "../result.ts";

const badge = z.enum(["curated", "verified_seller", "free", "paid", "open_source"]);
const sort = z.enum(["-created_at", "created_at", "title", "price_idr", "-price_idr", "relevance"]);
// Seller handles and listing slugs: lowercase letters, digits and single hyphens.
export const handleOrSlug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(64);

export const listingRef = {
  handle: handleOrSlug.describe("The seller's handle, as in search results"),
  slug: handleOrSlug.describe("The listing's slug, as in search results"),
};

export function registerCatalogTools(server: McpServer, api: Api): void {
  server.registerTool(
    "search_listings",
    {
      title: "Search Resnitch listings",
      description:
        "Search the Resnitch catalog of skills, plugins and MCP servers. Returns compact results; call get_listing for one listing's details. Needs no token.",
      inputSchema: z.object({
        q: z
          .string()
          .max(200)
          .optional()
          .describe("Words to search titles, summaries and tags for"),
        type: listingType.optional(),
        category: handleOrSlug.optional().describe("A category slug, such as coding"),
        badge: z.array(badge).optional().describe("Listings must carry every badge given"),
        sort: sort.optional().describe("Default: newest first, or relevance when q is set"),
        limit: z.number().int().min(1).max(50).optional().describe("Default 20"),
        offset: z.number().int().min(0).max(10_000).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      const page = await api.searchListings({
        q: args.q,
        type: args.type,
        category: args.category,
        badge: args.badge?.join(","),
        sort: args.sort,
        limit: args.limit,
        offset: args.offset,
      });
      return json({
        notice: untrusted,
        total: page.total ?? null,
        next_offset: page.hasMore ? page.offset + page.items.length : null,
        results: page.items.map(summary),
      });
    },
  );

  server.registerTool(
    "get_listing",
    {
      title: "Get a Resnitch listing",
      description:
        "Get one listing: description, price, badges, attribution (author, source and license of curated items) and how to install it. Needs no token.",
      inputSchema: z.object(listingRef),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ handle, slug }) => {
      const item = await api.getListing(handle, slug);
      return json({
        notice: untrusted,
        listing: {
          ...summary(item),
          tags: item.tags ?? [],
          description: item.body_md ?? "",
          attribution: item.attribution ?? null,
          seller: item.seller,
          updated_at: item.updated_at,
        },
        install: installHint(item),
      });
    },
  );
}

export function summary(item: Listing) {
  return {
    handle: item.seller.handle,
    slug: item.slug,
    title: item.title,
    summary: item.summary,
    type: item.type,
    category: item.category,
    badges: item.badges ?? [],
    price_idr: item.price_idr,
    origin: item.origin,
  };
}

function installHint(item: Listing): string {
  if (item.origin === "curated") {
    return "Curated open-source listing: the install tool adds it to the library and returns the upstream source and install facts. Nothing is downloaded from the upstream project.";
  }
  if (item.price_idr > 0) {
    return "Paid listing: it can be installed once it is in the library. Buying is not available in the agent.";
  }
  return "Free listing: the install tool adds it to the library and installs its newest approved version.";
}
