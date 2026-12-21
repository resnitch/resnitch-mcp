import { afterEach, describe, expect, it } from "vitest";
import { untrusted } from "../src/result.ts";
import { FakeApi, fail, libraryEntry, listMeta, ok } from "./fake-api.ts";
import { connect, testToken } from "./harness.ts";
import { Market, skillZip } from "./market.ts";

let session: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

function market() {
  const m = new Market();
  m.add({ slug: "code-review" }, [{ semver: "1.2.0", zip: skillZip("review") }]);
  m.add({ slug: "pro", price_idr: 99_000 });
  return m;
}

describe("my_library", () => {
  it("lists library entries with the newest version, and passes filters on", async () => {
    const m = market();
    m.library.push("alice/code-review");
    session = await connect(m.api, { token: testToken });
    const result = await session.call("my_library", {
      q: "review",
      type: "skill",
      sort: "title",
      limit: 5,
    });
    expect(result.data).toEqual({
      notice: untrusted,
      total: 1,
      next_offset: null,
      results: [
        expect.objectContaining({
          handle: "alice",
          slug: "code-review",
          source: "claim",
          latest: "1.2.0",
          installs_from: "artifact",
        }) as unknown,
      ],
    });
    const url = new URL(m.api.requests.at(-1)?.url ?? "");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: "review",
      type: "skill",
      sort: "title",
      limit: "5",
    });
    expect(m.api.requests.at(-1)?.headers.get("authorization")).toBe(`Bearer ${testToken}`);
  });

  it("shows a taken-down listing by what identifies it", async () => {
    const fake = new FakeApi().on("GET", /^\/api\/v1\/library$/, () =>
      ok(
        [
          libraryEntry({
            listing: {
              id: "l1",
              type: "skill",
              slug: "gone",
              origin: "seller",
              seller: { handle: "bob" },
            },
            latest_version: null,
            install: null,
          }),
        ],
        listMeta(1, 20, 0),
      ),
    );
    session = await connect(fake, { token: testToken });
    expect((await session.call("my_library", {})).data).toMatchObject({
      results: [
        {
          handle: "bob",
          slug: "gone",
          title: null,
          summary: null,
          latest: null,
          installs_from: null,
        },
      ],
    });
  });

  it("explains a missing token, a refused token and a missing scope", async () => {
    const fake = new FakeApi().on("GET", /^\/api\/v1\/library$/, (request) =>
      request.headers.get("authorization")?.endsWith("b".repeat(43))
        ? fail(403, "Token is missing the library:read scope")
        : fail(401, "Unauthorized"),
    );
    session = await connect(fake);
    expect((await session.call("my_library", {})).text).toContain("set RESNITCH_TOKEN");
    await session.close();
    session = await connect(fake, { token: testToken });
    expect((await session.call("my_library", {})).text).toContain("refused RESNITCH_TOKEN");
    await session.close();
    session = await connect(fake, { token: `rsn_pat_${"b".repeat(43)}` });
    expect((await session.call("my_library", {})).text).toContain("missing the library:read scope");
  });

  it("says when the API has no library yet", async () => {
    session = await connect(new FakeApi(), { token: testToken });
    const result = await session.call("my_library", {});
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("does not offer the library yet");
  });
});

describe("claim", () => {
  it("adds a free listing to the library, once", async () => {
    const m = market();
    session = await connect(m.api, { token: testToken });
    const first = await session.call("claim", { handle: "alice", slug: "code-review" });
    expect(first.data).toMatchObject({ entry: { slug: "code-review", latest: "1.2.0" } });
    expect((await session.call("claim", { handle: "alice", slug: "code-review" })).isError).toBe(
      false,
    );
    expect(m.library).toEqual(["alice/code-review"]);
  });

  it("does not buy a paid listing, and reports unknown ones", async () => {
    session = await connect(market().api, { token: testToken });
    expect((await session.call("claim", { handle: "alice", slug: "pro" })).text).toContain(
      "Buying is not available in the agent yet",
    );
    expect((await session.call("claim", { handle: "alice", slug: "nope" })).text).toContain(
      "Listing not found",
    );
  });
});
