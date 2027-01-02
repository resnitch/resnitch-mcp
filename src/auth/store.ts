import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { fileOf, systemVault, type Vault, writePrivate } from "./vault.ts";

// The sign-in of one API origin: the client it used and its tokens. It goes
// to the OS keychain; where that fails (a Linux box without a Secret Service,
// say), to a file only the user can read, with a warning, as gh does.

const credentials = z.object({
  clientId: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number(),
});
export type Credentials = z.infer<typeof credentials>;

export type StoreOptions = {
  home: string;
  vault?: Vault;
  warn?: (line: string) => void;
};

export type Store = ReturnType<typeof createStore>;

const lockWaitMs = 30_000;
// Longer than a refresh can take: two keychain calls of 15 seconds (vault.ts)
// and two requests of 20 (oauth.ts).
const staleLockMs = 90_000;

export function createStore(options: StoreOptions) {
  const dir = join(options.home, ".resnitch", "credentials");
  const vault = options.vault ?? systemVault(process.platform, dir);
  const warn =
    options.warn ??
    ((line: string) => {
      console.error(line);
    });
  let warned = false;

  function parse(raw: string | undefined): Credentials | undefined {
    if (raw === undefined) {
      return undefined;
    }
    try {
      const parsed = credentials.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    vaultName: vault.name,

    async load(origin: string): Promise<Credentials | undefined> {
      const [locked, plain] = await Promise.all([
        vault.get(origin).catch(() => undefined),
        readFile(fileOf(dir, origin, "json"), "utf8").catch(() => undefined),
      ]);
      // Both exist only if the keychain failed once after it worked; the
      // newer sign-in wins, since an older refresh token would revoke it.
      const found = [parse(locked), parse(plain)].filter((c) => c !== undefined);
      return found.toSorted((a, b) => b.expiresAt - a.expiresAt)[0];
    },

    async save(origin: string, value: Credentials): Promise<void> {
      const raw = JSON.stringify(credentials.parse(value));
      const plain = fileOf(dir, origin, "json");
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await vault.set(origin, raw);
      } catch {
        if (!warned) {
          warned = true;
          warn(
            `resnitch-mcp: could not use ${vault.name}, so the sign-in is stored unencrypted in ${plain}, readable only by you.`,
          );
        }
        await writePrivate(plain, raw);
        return;
      }
      await rm(plain, { force: true });
    },

    async clear(origin: string): Promise<void> {
      await vault.delete(origin).catch(() => undefined);
      await rm(fileOf(dir, origin, "json"), { force: true });
    },

    /**
     * Runs fn while no other process of this user holds the origin's lock.
     * A replaced refresh token revokes the grant, so every refresh reads and
     * writes the store under it.
     */
    async withLock<T>(origin: string, fn: () => Promise<T>): Promise<T> {
      const lock = fileOf(dir, origin, "lock");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const until = Date.now() + lockWaitMs;
      for (;;) {
        try {
          await mkdir(lock);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            throw error;
          }
        }
        // ponytail: a lock older than any refresh is taken as left by a
        // crash; a lock held over 90 seconds by a live process would be
        // broken too, which a refresh never takes.
        const since = await stat(lock).then(
          (s) => Date.now() - s.mtimeMs,
          () => 0,
        );
        if (since > staleLockMs) {
          await rm(lock, { recursive: true, force: true });
        } else if (Date.now() > until) {
          throw new Error("Timed out waiting for another resnitch-mcp to finish signing in.");
        } else {
          await sleep(50);
        }
      }
      try {
        return await fn();
      } finally {
        await rm(lock, { recursive: true, force: true });
      }
    },
  };
}
