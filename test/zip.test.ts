import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readZip, ZipError, zipLimits } from "../src/zip.ts";
import { zip } from "./zip-writer.ts";

const small = { ...zipLimits, files: 3, extractedBytes: 100, entries: 6 };

describe("readZip", () => {
  it("reads stored and deflated files, skipping folder entries", () => {
    const files = readZip(
      zip([
        { name: "SKILL.md", data: "---\nname: review\n---\n" },
        { name: "scripts/" },
        { name: "scripts/run.sh", data: "echo hi\n", method: 0 },
        { name: "empty.txt" },
      ]),
    );
    expect([...files.keys()]).toEqual(["SKILL.md", "scripts/run.sh", "empty.txt"]);
    expect(files.get("scripts/run.sh")?.toString()).toBe("echo hi\n");
  });

  it("reads a zip made by the system zip tool", async () => {
    const dir = await mkdtemp(join(tmpdir(), "resnitch-zip-"));
    try {
      await writeFile(join(dir, "SKILL.md"), "hello");
      execFileSync("/usr/bin/zip", ["-q", "-r", "out.zip", "SKILL.md"], { cwd: dir });
      expect(
        readZip(await readFile(join(dir, "out.zip")))
          .get("SKILL.md")
          ?.toString(),
      ).toBe("hello");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["zip slip", "../evil.sh"],
    ["zip slip inside a path", "a/../../evil.sh"],
    ["an absolute path", "/etc/cron.d/evil"],
    ["a backslash", "..\\evil.sh"],
    ["a drive letter", "C:/evil.sh"],
    ["a control character", "a\u0001b"],
    ["an empty segment", "a//b"],
    ["a dot segment", "./a"],
    ["a non-ASCII name", "caf\u00e9.md"],
    ["a right-to-left override", "a\u202Edm.exe"],
    ["a star", "a*.md"],
    ["a pipe", "a|b"],
    ["a quote", 'a"b'],
    ["a trailing dot", "docs./a.md"],
    ["a trailing space", "a.md "],
    ["a reserved Windows name", "docs/CON"],
    ["a reserved Windows name with an extension", "lpt1.txt"],
    ["a folder the scanner skips", "node_modules/x.js"],
    ["a component over 255 bytes", "a".repeat(256)],
  ])("refuses %s", (_, name) => {
    expect(() => readZip(zip([{ name, data: "x" }]))).toThrow(/unsafe path/);
  });

  it("names the entry as escaped data in its errors", () => {
    expect(() => readZip(zip([{ name: `${"x".repeat(150)}\u202E/..`, data: "x" }]))).toThrow(
      `unsafe path "${"x".repeat(100)}...": only printable ASCII`,
    );
    expect(() => readZip(zip([{ name: "a\u202Eb", data: "x" }]))).toThrow('"a\\u202eb"');
  });

  it("refuses symlinks and other special files", () => {
    expect(() => readZip(zip([{ name: "link", data: "/etc/passwd", mode: 0o120777 }]))).toThrow(
      '"link" is a symlink',
    );
    expect(() => readZip(zip([{ name: "bits", mode: 0o644 }]))).toThrow(
      '"bits" has a Unix mode without a file type',
    );
    expect(() => readZip(zip([{ name: "fifo", mode: 0o010644 }]))).toThrow(/special file/);
    expect(() => readZip(zip([{ name: "dir/", mode: 0o100644 }]))).toThrow(/special file/);
  });

  it("refuses zips over the size, file and entry limits", () => {
    expect(() => readZip(Buffer.alloc(11 << 20))).toThrow(/larger than/);
    const four = ["a", "b", "c", "d"].map((name) => ({ name, data: "x" }));
    expect(() => readZip(zip(four), small)).toThrow(/more than 3 files/);
    expect(() => readZip(zip([{ name: "big", data: "x".repeat(101) }]), small)).toThrow(
      /100 bytes/,
    );
    const folders = ["1/", "2/", "3/", "4/", "5/", "6/", "7/"].map((name) => ({ name }));
    expect(() => readZip(zip(folders), small)).toThrow(/more than 6 entries/);
  });

  it("stops a zip bomb at its declared size", () => {
    const bomb = zip([{ name: "bomb", data: Buffer.alloc(1 << 20), size: 10 }]);
    expect(bomb.length).toBeLessThan(2000);
    expect(() => readZip(bomb)).toThrow(/larger than declared/);
  });

  it("refuses sizes, checksums and names that do not match", () => {
    const short = zip([{ name: "a", data: "abc", method: 0, size: 2 }]);
    expect(() => readZip(short)).toThrow(/does not match its size/);
    const corrupt = zip([{ name: "a", data: "abc", method: 0 }]);
    corrupt[30 + 1] = "X".charCodeAt(0);
    expect(() => readZip(corrupt)).toThrow(/checksum/);
    expect(() => readZip(zip([{ name: "a.md", localName: "a.sh", data: "x" }]))).toThrow(
      /another name/,
    );
  });

  it("refuses duplicates, also in another letter case, and files used as folders", () => {
    expect(() => readZip(zip([{ name: "a" }, { name: "a" }]))).toThrow(/twice/);
    expect(() => readZip(zip([{ name: "README.md" }, { name: "readme.md" }]))).toThrow(/twice/);
    expect(() => readZip(zip([{ name: "a" }, { name: "a/b" }]))).toThrow(/inside a file/);
    expect(() => readZip(zip([{ name: "a/b" }, { name: "A" }]))).toThrow(/twice/);
  });

  it("refuses encryption, other compression methods, and things that are not zips", () => {
    expect(() => readZip(zip([{ name: "a", flags: 1 }]))).toThrow(/encrypted/);
    expect(() => readZip(zip([{ name: "a", data: "x", method: 12 }]))).toThrow(/method 12/);
    expect(() => readZip(Buffer.from("not a zip at all, just some text"))).toThrow(ZipError);
    expect(() => readZip(Buffer.alloc(0))).toThrow(/not a zip/);
  });
});
