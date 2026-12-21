import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { detectClient } from "../src/clients.ts";
import { fetchArtifact } from "../src/download.ts";
import { skillName } from "../src/skill.ts";

const body = Buffer.from("zip bytes");
const sha = createHash("sha256").update(body).digest("hex");
const serve = (response: () => Response) => () => Promise.resolve(response());

describe("fetchArtifact", () => {
  it("returns the bytes when the sha256 matches, and never follows redirects", async () => {
    let init: RequestInit | undefined;
    const fetch = (_: unknown, options?: RequestInit) => {
      init = options;
      return Promise.resolve(new Response(new Uint8Array(body)));
    };
    await expect(
      fetchArtifact(fetch, "https://api.resnitch.com", "https://cdn.example/a.zip", sha),
    ).resolves.toEqual(body);
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toBeUndefined();
  });

  it("refuses plain http unless the API and the URL are both local", async () => {
    const fetch = serve(() => new Response(new Uint8Array(body)));
    await expect(
      fetchArtifact(fetch, "https://api.resnitch.com", "http://cdn.example/a.zip", sha),
    ).rejects.toThrow("not https");
    await expect(
      fetchArtifact(fetch, "http://127.0.0.1:8080", "http://cdn.example/a.zip", sha),
    ).rejects.toThrow("not https");
    await expect(
      fetchArtifact(fetch, "http://127.0.0.1:8080", "http://127.0.0.1:9000/a.zip", sha),
    ).resolves.toEqual(body);
  });

  it("stops reading past 10 MiB, and reports HTTP errors", async () => {
    const big = serve(() => new Response(new Uint8Array((10 << 20) + 1)));
    await expect(
      fetchArtifact(big, "https://a.example", "https://b.example/z", sha),
    ).rejects.toThrow("larger than 10485760 bytes");
    const gone = serve(() => new Response("expired", { status: 403 }));
    await expect(
      fetchArtifact(gone, "https://a.example", "https://b.example/z", sha),
    ).rejects.toThrow("HTTP 403");
  });
});

describe("skillName", () => {
  const skill = (text: string) => new Map([["SKILL.md", Buffer.from(text)]]);
  it("reads a kebab-case name from the frontmatter, else nothing", () => {
    expect(skillName(skill("---\ndescription: x\nname: 'pdf-tools'\n---\n"))).toBe("pdf-tools");
    expect(skillName(skill("---\r\nname: docx\r\n---\r\n"))).toBe("docx");
    expect(skillName(skill("---\nname: ../../etc\n---\n"))).toBeUndefined();
    expect(skillName(skill("---\nname: Has Spaces\n---\n"))).toBeUndefined();
    expect(skillName(skill("---\ndescription: x\n---\nname: later\n"))).toBeUndefined();
    expect(skillName(skill("name: no-frontmatter\n"))).toBeUndefined();
    expect(skillName(new Map())).toBeUndefined();
  });
});

describe("detectClient", () => {
  it("knows the clients by the names they send", () => {
    expect(detectClient("claude-code")).toBe("claude-code");
    expect(detectClient("codex-mcp-client")).toBe("codex");
    expect(detectClient("cursor-vscode")).toBe("cursor");
    expect(detectClient("gemini-cli-mcp-client")).toBe("gemini-cli");
    expect(detectClient("antigravity-client")).toBe("antigravity");
    expect(detectClient("Visual Studio Code")).toBe("copilot");
    expect(detectClient("claude-ai")).toBeUndefined();
    expect(detectClient(undefined)).toBeUndefined();
  });
});
