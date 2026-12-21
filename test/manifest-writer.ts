// Run by installed.test.ts as a separate process: adds records one at a time to
// the codex manifest under HOME, to race another process doing the same.
import { updateManifest } from "../src/manifest.ts";

const [home = "", id = "", count = "0"] = process.argv.slice(2);
for (let i = 0; i < Number(count); i++) {
  await updateManifest(home, "codex", (installs) => [
    ...installs,
    {
      handle: "alice",
      slug: `${id}-${String(i)}`,
      type: "skill",
      listing_id: "l",
      entry_id: "e",
      version_id: "v",
      semver: "1.0.0",
      sha256: "0".repeat(64),
      scope: "user",
      path: `/skills/${id}-${String(i)}`,
      files: {},
      installed_at: new Date().toISOString(),
    },
  ]);
}
