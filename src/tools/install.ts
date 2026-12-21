import { dirname, join } from "node:path";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import * as z from "zod";
import { type Api, ApiError } from "../api.ts";
import { type ClientId, clientId, clientIds, detectClient, skillsFolder } from "../clients.ts";
import { changedFiles, placeTree, removeTree, replaceTree } from "../files.ts";
import {
  clientName,
  exists,
  fetchVersion,
  installRecord,
  modifiedError,
  paidError,
} from "../installer.ts";
import { readManifest, writeManifest } from "../manifest.ts";
import { json, untrusted } from "../result.ts";
import { skillName, upstreamStep } from "../skill.ts";
import { listingRef } from "./catalog.ts";
import { installedFor } from "./installed.ts";

const target = {
  ...listingRef,
  client: clientId
    .optional()
    .describe("The agent to install for; defaults to the one running this server"),
  scope: z
    .enum(["user", "project"])
    .default("user")
    .describe("user: every project; project: one project"),
  project_dir: z
    .string()
    .optional()
    .describe("Absolute project path for scope project; default: the server's folder"),
  dry_run: z.boolean().default(false).describe("Report what would change, and change nothing"),
};
type Target = z.infer<z.ZodObject<typeof target>>;

export function registerInstallTools(server: McpServer, api: Api, home: string, cwd: string): void {
  // One change at a time, so two calls never race on a folder or the manifest.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };

  function where(args: Target, ctx: ServerContext) {
    const client = args.client ?? detectClient(clientName(server, ctx));
    if (client === undefined) {
      throw new Error(
        `Cannot tell which agent this is. Pass client: one of ${clientIds.join(", ")}.`,
      );
    }
    return { client, root: skillsFolder(client, args.scope, home, args.project_dir ?? cwd) };
  }

  async function findRecord(args: Target, client: ClientId, root: string) {
    const records = await readManifest(home, client);
    const record = records.find(
      (r) => r.handle === args.handle && r.slug === args.slug && dirname(r.path) === root,
    );
    if (record === undefined) {
      throw new Error(`${args.handle}/${args.slug} is not installed for ${client} in ${root}.`);
    }
    return { records, record };
  }

  server.registerTool(
    "install",
    {
      title: "Install a Resnitch listing",
      description:
        "Install a listing for the user. Free listings are added to the library first. Skills are downloaded, checked against their sha256 and unpacked into the agent's skills folder; curated listings return their upstream source and install facts without downloading anything. Needs RESNITCH_TOKEN with library:read (and library:write to add free listings).",
      inputSchema: z.object(target),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (args, ctx) =>
      serial(async () => {
        const { client, root } = where(args, ctx);
        const installs = await installedFor(home, undefined);
        const same = installs.find(
          (r) =>
            r.client === client &&
            r.handle === args.handle &&
            r.slug === args.slug &&
            dirname(r.path) === root,
        );
        if (same !== undefined) {
          throw new Error(
            `${args.handle}/${args.slug} is already installed in ${same.path}. Use update.`,
          );
        }
        let entry = (await api.allLibrary()).find(
          (e) => e.listing.seller.handle === args.handle && e.listing.slug === args.slug,
        );
        let claimed = false;
        if (entry === undefined) {
          const listing = await api.getListing(args.handle, args.slug);
          if (listing.price_idr > 0) {
            throw paidError(`${args.handle}/${args.slug}`);
          }
          if (args.dry_run) {
            return json({ dry_run: true, would_claim: true, client, skills_folder: root });
          }
          entry = await api.claim(args.handle, args.slug).catch((error: unknown) => {
            throw error instanceof ApiError && error.code === "purchase_required"
              ? paidError(`${args.handle}/${args.slug}`)
              : error;
          });
          claimed = true;
        }
        if (entry.install?.kind === "upstream") {
          return json({
            notice: untrusted,
            claimed,
            kind: "upstream",
            type: entry.listing.type,
            source_url: entry.install.source_url,
            hints: entry.install.hints ?? {},
            skills_folder: entry.listing.type === "skill" ? root : undefined,
            next_step: upstreamStep(entry.listing.type),
          });
        }
        const got = await fetchVersion(api, entry);
        const path = join(root, skillName(got.files) ?? args.slug);
        const owner = installs.find((r) => r.path === path);
        if (owner !== undefined) {
          throw new Error(
            `${path} holds ${owner.handle}/${owner.slug}, installed for ${owner.client}.`,
          );
        }
        if (await exists(path)) {
          throw new Error(`${path} exists and was not installed by Resnitch; nothing was changed.`);
        }
        const summary = {
          client,
          path,
          semver: got.link.semver,
          sha256: got.link.sha256,
          files: got.files.size,
        };
        if (args.dry_run) {
          return json({ dry_run: true, claimed, would_install: summary });
        }
        const hashes = await placeTree(path, got.files);
        try {
          await writeManifest(home, client, [
            ...(await readManifest(home, client)),
            installRecord(entry, got, { scope: args.scope, path }, hashes),
          ]);
        } catch (error) {
          await removeTree(path);
          throw error;
        }
        return json({
          claimed,
          installed: summary,
          note: "Reload the agent if it does not list the new skill.",
        });
      }),
  );

  server.registerTool(
    "update",
    {
      title: "Update an installed Resnitch listing",
      description:
        "Replace an installed skill with the newest approved version, after the user confirmed it (see check_updates). Refuses when files in the folder changed since they were installed. Needs RESNITCH_TOKEN with library:read.",
      inputSchema: z.object(target),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args, ctx) =>
      serial(async () => {
        const { client, root } = where(args, ctx);
        const { records, record: old } = await findRecord(args, client, root);
        const entry = (await api.allLibrary()).find((e) => e.id === old.entry_id);
        if (entry === undefined) {
          throw new Error(`${args.handle}/${args.slug} is no longer in the library.`);
        }
        if (entry.install?.kind === "artifact" && entry.install.version_id === old.version_id) {
          return json({ up_to_date: true, semver: old.semver, path: old.path });
        }
        const changed = await changedFiles(old.path, old.files);
        if (changed !== null && changed.length > 0) {
          throw modifiedError(old.path, changed, "updated");
        }
        const got = await fetchVersion(api, entry);
        const summary = {
          client,
          path: old.path,
          from: old.semver,
          to: got.link.semver,
          files: got.files.size,
        };
        if (args.dry_run) {
          return json({ dry_run: true, would_update: summary });
        }
        const hashes =
          changed === null
            ? await placeTree(old.path, got.files)
            : await replaceTree(old.path, got.files);
        const next = installRecord(entry, got, { scope: old.scope, path: old.path }, hashes);
        await writeManifest(
          home,
          client,
          records.map((r) => (r === old ? next : r)),
        );
        return json({ updated: { ...summary, sha256: got.link.sha256 } });
      }),
  );

  server.registerTool(
    "uninstall",
    {
      title: "Uninstall a Resnitch listing",
      description:
        "Remove a skill this server installed. Refuses when files in the folder changed since they were installed. Needs no token.",
      inputSchema: z.object(target),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args, ctx) =>
      serial(async () => {
        const { client, root } = where(args, ctx);
        const { records, record: old } = await findRecord(args, client, root);
        const changed = await changedFiles(old.path, old.files);
        if (changed !== null && changed.length > 0) {
          throw modifiedError(old.path, changed, "removed");
        }
        if (args.dry_run) {
          return json({
            dry_run: true,
            would_remove: old.path,
            files: Object.keys(old.files).length,
          });
        }
        if (changed !== null) {
          await removeTree(old.path);
        }
        await writeManifest(
          home,
          client,
          records.filter((r) => r !== old),
        );
        return json({ removed: old.path });
      }),
  );
}
