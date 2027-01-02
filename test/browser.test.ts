import { describe, expect, it, vi } from "vitest";

const spawn = vi.hoisted(() => vi.fn(() => ({ on: vi.fn(), unref: vi.fn() })));
vi.mock("node:child_process", () => ({ spawn }));

const { openBrowser } = await import("../src/auth/login.ts");

describe("openBrowser", () => {
  it("passes the URL as one argument to the platform's opener, without a shell", () => {
    const url = "https://api.test/oauth/authorize?a=1&b=2";
    for (const [platform, command, args] of [
      ["darwin", "open", [url]],
      ["linux", "xdg-open", [url]],
      ["win32", "rundll32", ["url.dll,FileProtocolHandler", url]],
    ] as const) {
      spawn.mockClear();
      openBrowser(url, platform);
      expect(spawn).toHaveBeenCalledWith(command, args, { stdio: "ignore", detached: true });
    }
  });
});
