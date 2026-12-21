import { afterEach, describe, expect, it } from "vitest";
import { untrusted } from "../src/result.ts";
import { FakeApi, fail, listing, listMeta, ok } from "./fake-api.ts";
import { connect, testToken } from "./harness.ts";

let session: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await session?.close();
});

describe("search_listings", () => {
  it("sends the filters and returns compact results with the total", async () => {
    const fake = new FakeApi().on("GET", /^\/api\/v1\/listings$/, () =>
      ok(
        [listing(), listing({ slug: "lint", price_idr: 50_000, badges: ["paid"] })],
        listMeta(7, 2, 0),
      ),
    );
    session = await connect(fake, { token: testToken });
    const result = await session.call("search_listings", {
      q: "review",
      type: "skill",
      badge: ["free", "open_source"],
      sort: "title",
      limit: 2,
    });
    expect(result.isError).toBe(false);
    expect(result.data).toEqual({
      notice: untrusted,
      total: 7,
      next_offset: 2,
      results: [
        {
          handle: "alice",
          slug: "code-review",
          title: "Code review",
          summary: "Reviews a diff.",
          type: "skill",
          category: "coding",
          badges: ["free"],
          price_idr: 0,
          origin: "seller",
        },
        {
          handle: "alice",
          slug: "lint",
          title: "Code review",
          summary: "Reviews a diff.",
          type: "skill",
          category: "coding",
          badges: ["paid"],
          price_idr: 50_000,
          origin: "seller",
        },
      ],
    });
    const url = new URL(fake.requests[0]?.url ?? "");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: "review",
      type: "skill",
      badge: "free,open_source",
      sort: "title",
      limit: "2",
    });
    // Public routes never carry the token.
    expect(fake.requests[0]?.headers.get("authorization")).toBeNull();
  });

  it("reads the list shape the API served before resnitch-api#80", async () => {
    const fake = new FakeApi().on("GET", /^\/api\/v1\/listings$/, () =>
      ok({ items: [listing({ badges: undefined })], limit: 20, offset: 0, has_more: false }),
    );
    session = await connect(fake);
    const result = await session.call("search_listings");
    expect(result.data).toMatchObject({
      total: null,
      next_offset: null,
      results: [{ slug: "code-review", badges: [] }],
    });
  });

  it("rejects input outside the schema before calling the API", async () => {
    const fake = new FakeApi();
    session = await connect(fake);
    const result = await session.call("search_listings", { limit: 500, type: "virus" });
    expect(result.isError).toBe(true);
    expect(fake.requests).toHaveLength(0);
  });

  it("passes the API's 400 message on", async () => {
    const fake = new FakeApi().on("GET", /^\/api\/v1\/listings$/, () =>
      fail(400, "Invalid query", { sort: "relevance needs q" }),
    );
    session = await connect(fake);
    const result = await session.call("search_listings", { sort: "relevance" });
    expect(result).toMatchObject({ isError: true, text: "Invalid query" });
  });
});

describe("get_listing", () => {
  it("returns the description and attribution next to the untrusted notice", async () => {
    const attribution = {
      author_name: "Anthropic",
      author_url: "https://github.com/anthropics",
      source_url: "https://github.com/anthropics/skills/tree/main/skills/docx",
      homepage_url: null,
      license: "Apache-2.0",
    };
    const curated = listing({
      origin: "curated",
      badges: ["curated", "free", "open_source"],
      seller: { handle: "resnitch", display_name: "Resnitch" },
      attribution,
    });
    const fake = new FakeApi().on(
      "GET",
      /^\/api\/v1\/listings\/([^/]+)\/([^/]+)$/,
      (_, [handle, slug]) =>
        handle === "resnitch" && slug === "code-review"
          ? ok(curated)
          : fail(404, "Listing not found"),
    );
    session = await connect(fake);
    const result = await session.call("get_listing", { handle: "resnitch", slug: "code-review" });
    expect(result.data).toMatchObject({
      notice: untrusted,
      listing: {
        origin: "curated",
        description: curated.body_md,
        attribution,
      },
    });
    expect(result.text).toContain("Nothing is downloaded from the upstream project");
  });

  it("explains paid and free seller listings", async () => {
    const fake = new FakeApi().on("GET", /^\/api\/v1\/listings\/alice\/([^/]+)$/, (_, [slug]) =>
      ok(listing({ slug, price_idr: slug === "paid" ? 10_000 : 0 })),
    );
    session = await connect(fake);
    const paid = await session.call("get_listing", { handle: "alice", slug: "paid" });
    expect(paid.text).toContain("Buying is not available");
    const free = await session.call("get_listing", { handle: "alice", slug: "free" });
    expect(free.text).toContain("newest approved version");
  });

  it("refuses handles that are not slugs, so nothing odd reaches the URL", async () => {
    const fake = new FakeApi();
    session = await connect(fake);
    const result = await session.call("get_listing", { handle: "../admin", slug: "x" });
    expect(result.isError).toBe(true);
    expect(fake.requests).toHaveLength(0);
  });

  it("reports a missing listing and API failures", async () => {
    const fake = new FakeApi()
      .on("GET", /^\/api\/v1\/listings\/alice\/gone$/, () => fail(404, "Listing not found"))
      .on("GET", /^\/api\/v1\/listings\/alice\/busy$/, () => fail(429, "Too many requests"))
      .on(
        "GET",
        /^\/api\/v1\/listings\/alice\/down$/,
        () => new Response("<html>502</html>", { status: 502 }),
      )
      .on(
        "GET",
        /^\/api\/v1\/listings\/alice\/huge$/,
        () => new Response(new Uint8Array((4 << 20) + 1)),
      );
    session = await connect(fake);
    expect(await session.call("get_listing", { handle: "alice", slug: "gone" })).toMatchObject({
      isError: true,
      text: "Listing not found",
    });
    expect((await session.call("get_listing", { handle: "alice", slug: "busy" })).text).toContain(
      "rate limiting",
    );
    expect((await session.call("get_listing", { handle: "alice", slug: "down" })).text).toContain(
      "HTTP 502",
    );
    expect((await session.call("get_listing", { handle: "alice", slug: "huge" })).text).toContain(
      "The API response is larger than 4194304 bytes",
    );
    expect(fake.requests.map((request) => request.redirect)).toEqual(Array(4).fill("error"));
  });
});
