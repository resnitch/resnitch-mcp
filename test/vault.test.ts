import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStore } from "../src/auth/store.ts";
import { dpapi, fileOf, keychain, type Run, secretService } from "../src/auth/vault.ts";
import { memoryVault } from "./harness.ts";

const origin = "https://api.test";
const secret = '{"refreshToken":"rsn_ort_secret"}';
const signIn = { clientId: "c", accessToken: "a", refreshToken: "r", expiresAt: 1 };

type Call = { command: string; args: string[]; input: string | undefined };

/** A Run that records calls and answers from a list. */
function recorder(answers: { code: number; stdout: string }[] = []) {
  const calls: Call[] = [];
  const exec: Run = (command, args, input) => {
    calls.push({ command, args, input });
    return Promise.resolve(answers.shift() ?? { code: 0, stdout: "" });
  };
  return { calls, exec };
}

function argv(calls: Call[]): string {
  return calls.flatMap((c) => [c.command, ...c.args]).join(" ");
}

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "resnitch-vault-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("keychain", () => {
  it("passes the secret through stdin, hex encoded, never as an argument", async () => {
    const r = recorder();
    await keychain(r.exec).set(origin, secret);
    expect(r.calls).toEqual([
      {
        command: "security",
        args: ["-i"],
        input: `add-generic-password -U -s resnitch-mcp -a "${origin}" -l "Resnitch MCP" -X ${Buffer.from(secret).toString("hex")}\n`,
      },
    ]);
    expect(argv(r.calls)).not.toContain("rsn_ort_secret");
  });

  it("reads the item, and nothing when security finds none", async () => {
    const r = recorder([
      { code: 0, stdout: `${secret}\n` },
      { code: 44, stdout: "" },
    ]);
    const vault = keychain(r.exec);
    expect(await vault.get(origin)).toBe(secret);
    expect(await vault.get(origin)).toBeUndefined();
    expect(r.calls[0]?.args).toEqual([
      "find-generic-password",
      "-s",
      "resnitch-mcp",
      "-a",
      origin,
      "-w",
    ]);
  });

  it("fails when security does, and refuses an account it cannot quote", async () => {
    await expect(
      keychain(recorder([{ code: 2, stdout: "" }]).exec).set(origin, secret),
    ).rejects.toThrow(/exited with 2/);
    await expect(keychain(recorder().exec).set('a" -A "', secret)).rejects.toThrow(/quoted/);
  });
});

describe("secretService", () => {
  it("stores through stdin and looks up by service and account", async () => {
    const r = recorder([
      { code: 0, stdout: "" },
      { code: 0, stdout: secret },
      { code: 1, stdout: "" },
    ]);
    const vault = secretService(r.exec);
    await vault.set(origin, secret);
    expect(r.calls[0]).toEqual({
      command: "secret-tool",
      args: ["store", "--label=Resnitch MCP", "service", "resnitch-mcp", "account", origin],
      input: secret,
    });
    expect(await vault.get(origin)).toBe(secret);
    expect(await vault.get(origin)).toBeUndefined();
    expect(argv(r.calls)).not.toContain("rsn_ort_secret");
  });
});

describe("dpapi", () => {
  it("keeps only what PowerShell sealed, in a file only the user can read", async () => {
    const dir = join(home, "credentials");
    const r = recorder([
      { code: 0, stdout: "c2VhbGVk\r\n" },
      { code: 0, stdout: `${secret}\r\n` },
    ]);
    const vault = dpapi(dir, r.exec);
    await vault.set(origin, secret);
    const file = fileOf(dir, origin, "dpapi");
    expect(await readFile(file, "utf8")).toBe("c2VhbGVk");
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    expect(await vault.get(origin)).toBe(secret);
    expect(r.calls.map((c) => [c.command, c.args.slice(0, 3), c.input])).toEqual([
      ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command"], secret],
      ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command"], "c2VhbGVk"],
    ]);
    await vault.delete(origin);
    expect(await vault.get(origin)).toBeUndefined();
  });
});

describe("createStore", () => {
  it("falls back to a private file with one warning when the keychain fails", async () => {
    const warnings: string[] = [];
    const vault = memoryVault();
    vault.set = () => Promise.reject(new Error("no keyring"));
    const store = createStore({ home, vault, warn: (line) => warnings.push(line) });
    await store.save(origin, signIn);
    await store.save(origin, { ...signIn, expiresAt: 2 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("unencrypted");
    const file = fileOf(join(home, ".resnitch", "credentials"), origin, "json");
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    expect(await store.load(origin)).toEqual({ ...signIn, expiresAt: 2 });
    await store.clear(origin);
    expect(await store.load(origin)).toBeUndefined();
  });

  it("takes the newer of the keychain and the file, and drops the file once the keychain works", async () => {
    const vault = memoryVault();
    const store = createStore({ home, vault, warn: () => undefined });
    await store.save(origin, signIn);
    const working = vault.set.bind(vault);
    vault.set = () => Promise.reject(new Error("locked"));
    await store.save(origin, { ...signIn, refreshToken: "newer", expiresAt: 5 });
    expect((await store.load(origin))?.refreshToken).toBe("newer");
    vault.set = working;
    await store.save(origin, { ...signIn, refreshToken: "newest", expiresAt: 9 });
    expect(await readdir(join(home, ".resnitch", "credentials"))).toEqual([]);
    expect((await store.load(origin))?.refreshToken).toBe("newest");
  });

  it("ignores what does not parse", async () => {
    const vault = memoryVault();
    vault.items.set(origin, "not json");
    expect(await createStore({ home, vault }).load(origin)).toBeUndefined();
  });

  it("runs one holder of the lock at a time, and breaks a lock left by a crash", async () => {
    const store = createStore({ home, vault: memoryVault() });
    const order: string[] = [];
    const hold = (name: string) =>
      store.withLock(origin, async () => {
        order.push(`${name} in`);
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push(`${name} out`);
      });
    await Promise.all([hold("a"), hold("b")]);
    // Either may win the lock; neither enters while the other holds it.
    expect(["a in,a out,b in,b out", "b in,b out,a in,a out"]).toContain(order.join());
    const lock = fileOf(join(home, ".resnitch", "credentials"), origin, "lock");
    await mkdir(lock);
    // A refresh can take 70 seconds: two keychain calls of 15 and two requests of 20.
    const slow = new Date(Date.now() - 75_000);
    await utimes(lock, slow, slow);
    const waiting = store.withLock(origin, () => Promise.resolve("taken"));
    const early = new Promise((resolve) => setTimeout(resolve, 150, "still held"));
    expect(await Promise.race([waiting, early])).toBe("still held");
    const old = new Date(Date.now() - 100_000);
    await utimes(lock, old, old);
    expect(await waiting).toBe("taken");
  });
});
