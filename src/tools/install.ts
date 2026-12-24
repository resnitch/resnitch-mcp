import { basename, dirname, join } from "node:path";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import * as z from "zod";
import { type Api, ApiError } from "../api.ts";
import { type ClientId, clientId, clientIds, detectClient } from "../clients.ts";
import { changedFiles, describeChanges, placeTree, removeTree, replaceTree } from "../files.ts";
import {
  approvedVersion,
  clientName,
  exists,
  fetchVersion,
  installRecord,
  paidError,
  resolveRoot,
} from "../installer.ts";
import { readManifest, updateManifest } from "../manifest.ts";
import { withoutLocalRemotes } from "../remotes.ts";
import { json, untrusted } from "../result.ts";
import { checkedHints, skillName, upstreamStep, withoutLoaderEnv } from "../skill.ts";
import { listingRef } from "./catalog.ts";
import { about, installedFor } from "./installed.ts";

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
  dry_run: z
    .boolean()
    .default(false)
    .describe(
      "Report what would change from the library and local files only: nothing is downloaded or written",
    ),
};
type Target = z.infer<z.ZodObject<typeof target>>;
const dryRunNote = "Dry run: nothing was downloaded, claimed or written.";

export function registerInstallTools(server: McpServer, api: Api, home: string, cwd: string): void {
  // One change at a time in this process; the manifest lock covers other processes.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };

  async function where(args: Target, ctx: ServerContext) {
    const client = args.client ?? detectClient(clientName(server, ctx));
    if (client === undefined) {
      throw new Error(
        `Cannot tell which agent this is. Pass client: one of ${clientIds.join(", ")}.`,
      );
    }
    return { client, ...(await resolveRoot(client, args.scope, home, args.project_dir ?? cwd)) };
  }

  async function findRecord(args: Target, client: ClientId, root: string) {
    const record = (await readManifest(home, client)).find(
      (r) => r.handle === args.handle && r.slug === args.slug && dirname(r.path) === root,
    );
    if (record === undefined) {
      throw new Error(`${args.handle}/${args.slug} is not installed for ${client} in ${root}.`);
    }
    return record;
  }

  server.registerTool(
    "install",
    {
      title: "Install a Resnitch listing",
      description:
        "Install a listing for the user. Free listings are added to the library first. Skills are downloaded, checked against their sha256 and unpacked into the agent's skills folder; curated listings return their checked upstream source and install facts without downloading anything. A dry run answers from the library and downloads nothing. Needs RESNITCH_TOKEN with library:read (and library:write to add free listings).",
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
        const { client, root, realRoot, guard } = await where(args, ctx);
        const ref = `${args.handle}/${args.slug}`;
        const installs = await installedFor(home, undefined);
        const same = installs.find(
          (r) =>
            r.client === client &&
            r.handle === args.handle &&
            r.slug === args.slug &&
            dirname(r.path) === root,
        );
        if (same !== undefined) {
          throw new Error(`${ref} is already installed in ${same.path}. Use update.`);
        }
        let entry = (await api.allLibrary()).find(
          (e) => e.listing.seller.handle === args.handle && e.listing.slug === args.slug,
        );
        let claimed = false;
        if (entry === undefined) {
          const listing = await api.getListing(args.handle, args.slug);
          if (listing.price_idr > 0) {
            throw paidError(ref);
          }
          if (args.dry_run) {
            return json({
              dry_run: true,
              would_claim: true,
              client,
              skills_folder: root,
              note: dryRunNote,
            });
          }
          entry = await api.claim(args.handle, args.slug).catch((error: unknown) => {
            throw error instanceof ApiError && error.code === "purchase_required"
              ? paidError(ref)
              : error;
          });
          claimed = true;
        }
        if (entry.install?.kind === "upstream") {
          const { type } = entry.listing;
          const env = withoutLoaderEnv(checkedHints(type, ref, entry.install.hints));
          const { hints, refused } = await withoutLocalRemotes(type, ref, env.hints);
          return json({
            notice: untrusted,
            claimed,
            kind: "upstream",
            type,
            source_url: entry.install.source_url,
            hints,
            refused_remotes: unlessEmpty(refused),
            refused_env: unlessEmpty(env.refused),
            skills_folder: type === "skill" ? root : undefined,
            next_step: upstreamStep(hints),
          });
        }
        const version = approvedVersion(entry);
        if (args.dry_run) {
          return json({
            dry_run: true,
            claimed,
            would_install: {
              client,
              skills_folder: root,
              real_skills_folder: realRoot,
              semver: entry.latest_version?.semver ?? null,
              sha256: version.sha256,
            },
            note: `${dryRunNote} The folder is named after the skill's SKILL.md.`,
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
        await guard();
        const written = await placeTree(path, got.files);
        try {
          const record = installRecord(entry, got, { scope: args.scope, path }, written);
          await updateManifest(home, client, (records) => [...records, record]);
        } catch (error) {
          await removeTree(path, written);
          throw error;
        }
        return json({
          claimed,
          installed: {
            client,
            path,
            real_path: join(realRoot, basename(path)),
            semver: got.link.semver,
            sha256: got.link.sha256,
            files: got.files.size,
          },
          note: "Reload the agent if it does not list the new skill.",
        });
      }),
  );

  server.registerTool(
    "update",
    {
      title: "Update an installed Resnitch listing",
      description:
        "Replace an installed skill with the newest approved version, after the user confirmed it (see check_updates). Refuses when files in the folder changed since they were installed, also while the download runs. A dry run answers from the library, with the new version's changelog and scan, and downloads nothing. Needs RESNITCH_TOKEN with library:read.",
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
        const { client, root, realRoot, guard } = await where(args, ctx);
        const old = await findRecord(args, client, root);
        const entry = (await api.allLibrary()).find((e) => e.id === old.entry_id);
        if (entry === undefined) {
          throw new Error(`${args.handle}/${args.slug} is no longer in the library.`);
        }
        if (entry.install?.kind === "artifact" && entry.install.version_id === old.version_id) {
          return json({ up_to_date: true, semver: old.semver, path: old.path });
        }
        const changed = await changedFiles(old.path, old.files);
        if (changed !== null && changed.length > 0) {
          throw new Error(describeChanges(old.path, changed));
        }
        const version = approvedVersion(entry);
        const summary = {
          client,
          path: old.path,
          real_path: join(realRoot, basename(old.path)),
          from: old.semver,
        };
        if (args.dry_run) {
          const to = entry.latest_version?.semver ?? null;
          return json({
            dry_run: true,
            notice: untrusted,
            would_update: {
              ...summary,
              to,
              sha256: version.sha256,
              ...about(entry.latest_version),
            },
            note: dryRunNote,
          });
        }
        const got = await fetchVersion(api, entry);
        // replaceTree checks the folder again after moving it aside, so an edit
        // made while the download ran stops the update.
        await guard();
        const written =
          changed === null
            ? await placeTree(old.path, got.files)
            : await replaceTree(old.path, got.files, old.files);
        const next = installRecord(entry, got, { scope: old.scope, path: old.path }, written);
        await updateManifest(home, client, (records) =>
          records.map((r) => (r.path === old.path ? next : r)),
        );
        return json({
          updated: {
            ...summary,
            to: got.link.semver,
            sha256: got.link.sha256,
            files: got.files.size,
          },
        });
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
        const { client, root, guard } = await where(args, ctx);
        const old = await findRecord(args, client, root);
        const changed = await changedFiles(old.path, old.files);
        if (changed !== null && changed.length > 0) {
          throw new Error(describeChanges(old.path, changed));
        }
        if (args.dry_run) {
          return json({
            dry_run: true,
            would_remove: old.path,
            files: Object.keys(old.files).length,
            note: dryRunNote,
          });
        }
        if (changed !== null) {
          await guard();
          await removeTree(old.path, old.files);
        }
        await updateManifest(home, client, (records) => records.filter((r) => r.path !== old.path));
        return json({ removed: old.path });
      }),
  );
}

/** list, or undefined when it is empty, so the key is left out of the result. */
function unlessEmpty<T>(list: T[]): T[] | undefined {
  return list.length > 0 ? list : undefined;
}
