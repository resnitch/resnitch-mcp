import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// The OS keychain, through the system's own tools, so the package needs no
// native dependency: security on macOS, secret-tool (libsecret) on Linux,
// and DPAPI through PowerShell on Windows, as MSAL's token cache does there.
// The secret always goes through stdin, never argv, which other users can
// read in the process list.

export type Vault = {
  /** Where secrets go, for messages. */
  readonly name: string;
  get(account: string): Promise<string | undefined>;
  set(account: string, secret: string): Promise<void>;
  delete(account: string): Promise<void>;
};

export type Run = (
  command: string,
  args: string[],
  input?: string,
) => Promise<{ code: number; stdout: string }>;

const service = "resnitch-mcp";
const label = "Resnitch MCP";

/** Runs a command without a shell; stderr is dropped, so a tool cannot echo a secret. */
export const run: Run = (command, args, input = "") =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 15_000,
      windowsHide: true,
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout });
    });
    // A tool that exits before reading its input must not crash the server.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });

function check(tool: string, code: number): void {
  if (code !== 0) {
    throw new Error(`${tool} exited with ${String(code)}`);
  }
}

export function keychain(exec: Run = run): Vault {
  return {
    name: "the macOS keychain",
    async get(account) {
      const r = await exec("security", [
        "find-generic-password",
        "-s",
        service,
        "-a",
        account,
        "-w",
      ]);
      return r.code === 0 ? r.stdout.replace(/\n$/, "") : undefined;
    },
    async set(account, secret) {
      // The account is the API origin, checked in config.ts; a quote or
      // space would break the command line security -i reads.
      if (/["\s\\]/.test(account)) {
        throw new Error("The account name cannot be quoted for security -i");
      }
      const hex = Buffer.from(secret, "utf8").toString("hex");
      const r = await exec(
        "security",
        ["-i"],
        `add-generic-password -U -s ${service} -a "${account}" -l "${label}" -X ${hex}\n`,
      );
      check("security", r.code);
    },
    async delete(account) {
      await exec("security", ["delete-generic-password", "-s", service, "-a", account]);
    },
  };
}

export function secretService(exec: Run = run): Vault {
  const attributes = (account: string) => ["service", service, "account", account];
  return {
    name: "the Secret Service keyring",
    async get(account) {
      const r = await exec("secret-tool", ["lookup", ...attributes(account)]);
      return r.code === 0 && r.stdout !== "" ? r.stdout : undefined;
    },
    async set(account, secret) {
      const r = await exec(
        "secret-tool",
        ["store", `--label=${label}`, ...attributes(account)],
        secret,
      );
      check("secret-tool", r.code);
    },
    async delete(account) {
      await exec("secret-tool", ["clear", ...attributes(account)]);
    },
  };
}

const protect = `Add-Type -AssemblyName System.Security
$b = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd())
[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b, $null, 'CurrentUser'))`;
const unprotect = `Add-Type -AssemblyName System.Security
$b = [Convert]::FromBase64String([Console]::In.ReadToEnd())
[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'CurrentUser'))`;

/** DPAPI: a file under dir that only this Windows user can decrypt. */
export function dpapi(dir: string, exec: Run = run): Vault {
  const ps = (script: string, input: string) =>
    exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], input);
  return {
    name: "a DPAPI-encrypted file",
    async get(account) {
      const sealed = await readFile(fileOf(dir, account, "dpapi"), "utf8").catch(() => undefined);
      if (sealed === undefined) {
        return undefined;
      }
      const r = await ps(unprotect, sealed);
      return r.code === 0 ? r.stdout.replace(/\r?\n$/, "") : undefined;
    },
    async set(account, secret) {
      const r = await ps(protect, secret);
      check("powershell", r.code);
      await writePrivate(fileOf(dir, account, "dpapi"), r.stdout.trim());
    },
    async delete(account) {
      await rm(fileOf(dir, account, "dpapi"), { force: true });
    },
  };
}

export function systemVault(platform: NodeJS.Platform, dir: string): Vault {
  if (platform === "darwin") {
    return keychain();
  }
  return platform === "win32" ? dpapi(dir) : secretService();
}

/** A file per account under dir, named by a hash so any origin makes a valid name. */
export function fileOf(dir: string, account: string, extension: string): string {
  const name = createHash("sha256").update(account).digest("hex").slice(0, 32);
  return join(dir, `${name}.${extension}`);
}

/** Writes a file only its owner can read, in one rename. */
export async function writePrivate(path: string, data: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${String(process.pid)}.tmp`;
  // mode applies only to a new file, so a leftover from a crash goes first.
  await rm(temporary, { force: true });
  await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}
