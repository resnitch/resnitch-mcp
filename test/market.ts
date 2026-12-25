import { createHash } from "node:crypto";
import { FakeApi, fail, listing, listMeta, ok } from "./fake-api.ts";
import { type ZipEntryInput, zip } from "./zip-writer.ts";

// A fake marketplace behind the fake API: a catalog, the user's library, and
// the zips of approved versions, with the routes of resnitch-api#59.

// about is what the library adds to a version: its changelog and scan
// (resnitch-api#272), left out as an older API does when it is not given.
type Version = { id: string; semver: string; zip: Buffer; sha256: string; about: object };
type Item = { listing: ReturnType<typeof listing>; versions: Version[]; install?: unknown };

export const skillZip = (name: string, body = "Body.", extra: ZipEntryInput[] = []) =>
  zip([
    { name: "SKILL.md", data: `---\nname: ${name}\ndescription: A test skill.\n---\n${body}\n` },
    ...extra,
  ]);

export class Market {
  readonly api = new FakeApi();
  readonly items = new Map<string, Item>();
  readonly library: string[] = [];
  /** Served instead of a version's real zip, to test the sha256 check. */
  readonly tampered = new Map<string, Buffer>();
  /** Runs while a zip is being served, to change things during a download. */
  onDownload: (() => Promise<void>) | undefined;
  private ids = 0;

  constructor() {
    this.api
      .on("GET", /^\/api\/v1\/listings\/([^/]+)\/([^/]+)$/, (_, [handle, slug]) => {
        const item = this.items.get(`${handle ?? ""}/${slug ?? ""}`);
        return item ? ok(item.listing) : fail(404, "Listing not found");
      })
      .on("POST", /^\/api\/v1\/listings\/([^/]+)\/([^/]+)\/claim$/, (_, [handle, slug]) => {
        const key = `${handle ?? ""}/${slug ?? ""}`;
        const item = this.items.get(key);
        if (item === undefined) {
          return fail(404, "Listing not found");
        }
        if (this.library.includes(key)) {
          return ok(this.entry(key));
        }
        if (item.listing.price_idr > 0) {
          return fail(402, "This listing must be bought", { error: "purchase_required" });
        }
        this.library.push(key);
        return ok(this.entry(key), undefined, 201);
      })
      .on("GET", /^\/api\/v1\/library$/, (request) => {
        const params = new URL(request.url).searchParams;
        const limit = Number(params.get("limit") ?? 20);
        const offset = Number(params.get("offset") ?? 0);
        const all = this.library.map((key) => this.entry(key));
        return ok(all.slice(offset, offset + limit), listMeta(all.length, limit, offset));
      })
      .on(
        "GET",
        /^\/api\/v1\/library\/([^/]+)\/versions\/([^/]+)\/download$/,
        (request, [entryId, versionId]) => {
          const key = this.library.find((k) => this.entryId(k) === entryId);
          const version = key && this.items.get(key)?.versions.find((v) => v.id === versionId);
          if (!version) {
            return fail(404, "Not found");
          }
          const origin = new URL(request.url).origin;
          return ok({
            url: `${origin}/artifacts/${version.id}.zip?X-Amz-Signature=secret`,
            sha256: version.sha256,
            semver: version.semver,
            version_id: version.id,
            filename: "x.zip",
            expires_at: "2026-12-21T00:05:00Z",
          });
        },
      )
      .on("GET", /^\/artifacts\/([^/]+)\.zip$/, async (_, [versionId]) => {
        await this.onDownload?.();
        const version = [...this.items.values()]
          .flatMap((i) => i.versions)
          .find((v) => v.id === versionId);
        const body = this.tampered.get(versionId ?? "") ?? version?.zip;
        return body ? new Response(new Uint8Array(body)) : new Response("missing", { status: 404 });
      });
  }

  /** Adds a listing; seller listings get approved versions, curated ones an install descriptor. */
  add(
    overrides: Record<string, unknown>,
    versions: { semver: string; zip: Buffer }[] = [],
    install?: unknown,
  ) {
    const item: Item = {
      listing: listing({ id: this.id(), ...overrides }),
      versions: [],
      install,
    };
    this.items.set(`${item.listing.seller.handle}/${item.listing.slug}`, item);
    for (const v of versions) {
      this.release(`${item.listing.seller.handle}/${item.listing.slug}`, v.semver, v.zip);
    }
    return item;
  }

  release(key: string, semver: string, body: Buffer, about: object = {}) {
    const sha256 = createHash("sha256").update(body).digest("hex");
    this.items.get(key)?.versions.push({ id: this.id(), semver, zip: body, sha256, about });
  }

  /** The sha256 of a listing's newest version. */
  sha(key: string): string {
    return this.items.get(key)?.versions.at(-1)?.sha256 ?? "";
  }

  private id() {
    this.ids += 1;
    return `0193f1a0-0000-7000-8000-${String(this.ids).padStart(12, "0")}`;
  }

  private entryId(key: string) {
    return `entry-${key.replace("/", "-")}`;
  }

  private entry(key: string) {
    const item = this.items.get(key);
    if (item === undefined) {
      throw new Error(`no listing ${key}`);
    }
    const latest = item.versions.at(-1);
    let install = item.install ?? null;
    if (latest) {
      install = { kind: "artifact", version_id: latest.id, sha256: latest.sha256 };
    }
    return {
      id: this.entryId(key),
      source: "claim",
      claimed_at: "2026-12-05T00:00:00Z",
      listing: { ...item.listing, body_md: undefined },
      latest_version: latest
        ? {
            id: latest.id,
            semver: latest.semver,
            sha256: latest.sha256,
            created_at: "2026-12-05T00:00:00Z",
            ...latest.about,
          }
        : null,
      install,
    };
  }
}
