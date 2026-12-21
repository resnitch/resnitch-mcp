import { crc32, inflateRawSync } from "node:zlib";
import { quoteName } from "./result.ts";

// A zip reader for the canonical zips the API serves (resnitch-api#57: regular
// files and folders, stored or deflated, no ZIP64). Everything is checked before
// anything is written, and every rule here also holds against a hostile zip.

/** The scanner's limits (resnitch-api internal/.../artifact). */
export const zipLimits = {
  zipBytes: 10 << 20,
  extractedBytes: 50 << 20,
  files: 500,
  entries: 1000,
};

export class ZipError extends Error {
  override name = "ZipError";
}

const eocdSignature = 0x06_05_4b_50;
const centralSignature = 0x02_01_4b_50;
const localSignature = 0x04_03_4b_50;
const unixHost = 3;
const typeMask = 0o170000;
const regularFile = 0o100000;
const directory = 0o040000;
const symlink = 0o120000;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The files in zip, by their checked relative path. Folders are implied by paths. */
export function readZip(zip: Buffer, limits = zipLimits): Map<string, Buffer> {
  if (zip.length > limits.zipBytes) {
    throw new ZipError(`the zip is larger than ${String(limits.zipBytes)} bytes`);
  }
  const eocd = findEnd(zip);
  const count = zip.readUInt16LE(eocd + 10);
  const size = zip.readUInt32LE(eocd + 12);
  const start = zip.readUInt32LE(eocd + 16);
  if (
    zip.readUInt32LE(eocd + 4) !== 0 ||
    zip.readUInt16LE(eocd + 8) !== count ||
    start + size > eocd
  ) {
    throw new ZipError("the zip is split, ZIP64, or damaged");
  }
  if (count > limits.entries) {
    throw new ZipError(`the zip has more than ${String(limits.entries)} entries`);
  }
  const files = new Map<string, Buffer>();
  const seen = new Set<string>();
  let total = 0;
  let at = start;
  for (let i = 0; i < count; i++) {
    const entry = central(zip, at, start + size);
    at = entry.next;
    if (entry.dir) {
      continue;
    }
    total += entry.size;
    if (files.size >= limits.files || total > limits.extractedBytes) {
      throw new ZipError(
        `the zip holds more than ${String(limits.files)} files or ${String(limits.extractedBytes)} bytes`,
      );
    }
    claim(seen, entry.name);
    files.set(entry.name, contents(zip, entry, start));
  }
  return files;
}

function findEnd(zip: Buffer): number {
  // The end record is 22 bytes plus a comment of up to 65535.
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xff_ff); at--) {
    if (zip.readUInt32LE(at) === eocdSignature) {
      return at;
    }
  }
  throw new ZipError("not a zip file");
}

type Entry = {
  name: string;
  nameBytes: Buffer;
  dir: boolean;
  method: number;
  crc: number;
  compressed: number;
  size: number;
  offset: number;
  next: number;
};

function central(zip: Buffer, at: number, end: number): Entry {
  if (at + 46 > end || zip.readUInt32LE(at) !== centralSignature) {
    throw new ZipError("the central directory is damaged");
  }
  const nameLength = zip.readUInt16LE(at + 28);
  const next = at + 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  if (next > end) {
    throw new ZipError("the central directory is damaged");
  }
  const nameBytes = zip.subarray(at + 46, at + 46 + nameLength);
  let raw: string;
  try {
    raw = utf8.decode(nameBytes);
  } catch {
    throw new ZipError("an entry name is not valid UTF-8");
  }
  if ((zip.readUInt16LE(at + 8) & 1) !== 0) {
    throw new ZipError(`${quoteName(raw)} is encrypted`);
  }
  const dir = raw.endsWith("/");
  const name = checkName(dir ? raw.slice(0, -1) : raw);
  checkType(name, dir, zip.readUInt8(at + 5), zip.readUInt32LE(at + 38) >>> 16);
  return {
    name,
    nameBytes,
    dir,
    method: zip.readUInt16LE(at + 10),
    crc: zip.readUInt32LE(at + 16),
    compressed: zip.readUInt32LE(at + 20),
    size: zip.readUInt32LE(at + 24),
    offset: zip.readUInt32LE(at + 42),
    next,
  };
}

// The scanner's path rule (resnitch-api internal/domain/artifact checkName):
// printable ASCII without the characters Windows refuses, so no two names meet
// through Unicode normalization, case folding or trimming on any OS.
const badChar = /[^\x20-\x7e]|[\\:*?"<>|]/;
const reservedOnWindows = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const skippedDirs = new Set([
  ".git",
  "__pycache__",
  "node_modules",
  ".venv",
  "venv",
  ".tox",
  ".pytest_cache",
]);

/** A relative path with no way out of the folder it is written to, on any OS. */
export function checkName(name: string): string {
  const reason = nameProblem(name);
  if (reason !== undefined) {
    throw new ZipError(`unsafe path ${quoteName(name)}: ${reason}`);
  }
  return name;
}

function nameProblem(name: string): string | undefined {
  if (name === "" || name.length > 1024) {
    return "empty or longer than 1024 bytes";
  }
  if (name.startsWith("/")) {
    return "absolute";
  }
  if (badChar.test(name)) {
    return 'only printable ASCII without \\ : * ? " < > | is accepted';
  }
  for (const part of name.split("/")) {
    if (part === "" || part === "." || part === "..") {
      return 'an empty, "." or ".." component';
    }
    if (part.length > 255 || part.endsWith(".") || part.endsWith(" ")) {
      return "a component is longer than 255 bytes or ends in a dot or a space";
    }
    if (reservedOnWindows.test(part) || skippedDirs.has(part)) {
      return `${part} is a reserved name`;
    }
  }
  return undefined;
}

function checkType(name: string, dir: boolean, host: number, mode: number) {
  if (host !== unixHost || mode === 0) {
    return; // no Unix mode stored: the trailing slash decides
  }
  const type = mode & typeMask;
  if (type === 0) {
    throw new ZipError(`${quoteName(name)} has a Unix mode without a file type`);
  }
  if (type === symlink) {
    throw new ZipError(`${quoteName(name)} is a symlink`);
  }
  if (type !== (dir ? directory : regularFile)) {
    throw new ZipError(`${quoteName(name)} is a special file, or a file stored as a folder`);
  }
}

/** Records name and its folders; a second entry with the same path, in any letter case, fails. */
function claim(seen: Set<string>, name: string) {
  const key = name.toLowerCase();
  const parts = key.split("/");
  for (let i = 1; i < parts.length; i++) {
    const folder = parts.slice(0, i).join("/");
    if (seen.has(`f:${folder}`)) {
      throw new ZipError(`${quoteName(name)} is inside a file`);
    }
    seen.add(`d:${folder}`);
  }
  if (seen.has(`f:${key}`) || seen.has(`d:${key}`)) {
    throw new ZipError(`${quoteName(name)} appears twice`);
  }
  seen.add(`f:${key}`);
}

function contents(zip: Buffer, entry: Entry, centralStart: number): Buffer {
  const at = entry.offset;
  if (at + 30 > centralStart || zip.readUInt32LE(at) !== localSignature) {
    throw new ZipError(`${quoteName(entry.name)} has no local header`);
  }
  const nameLength = zip.readUInt16LE(at + 26);
  const start = at + 30 + nameLength + zip.readUInt16LE(at + 28);
  // Readers that trust the local name would see another file than this one.
  if (!zip.subarray(at + 30, at + 30 + nameLength).equals(entry.nameBytes)) {
    throw new ZipError(`${quoteName(entry.name)} has another name in its local header`);
  }
  if (start + entry.compressed > centralStart) {
    throw new ZipError(`${quoteName(entry.name)} runs past the file data`);
  }
  const packed = zip.subarray(start, start + entry.compressed);
  let data: Buffer;
  if (entry.method === 0) {
    data = packed;
  } else if (entry.method === 8) {
    try {
      // Inflating stops at the declared size, so a zip bomb cannot exceed it.
      data = inflateRawSync(packed, { maxOutputLength: Math.max(entry.size, 1) });
    } catch {
      throw new ZipError(`${quoteName(entry.name)} is larger than declared or damaged`);
    }
  } else {
    throw new ZipError(`${quoteName(entry.name)} uses compression method ${String(entry.method)}`);
  }
  if (data.length !== entry.size || crc32(data) !== entry.crc) {
    throw new ZipError(`${quoteName(entry.name)} does not match its size or checksum`);
  }
  return Buffer.from(data);
}
