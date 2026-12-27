import * as z from "zod";
import { clientId } from "../clients.ts";
import { listingRef } from "./catalog.ts";

// The input that install, update and uninstall share.
export const target = {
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
export type Target = z.infer<z.ZodObject<typeof target>>;
