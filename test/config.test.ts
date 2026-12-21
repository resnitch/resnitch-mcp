import { describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import { loadConfig } from "../src/config.ts";
import { testToken } from "./harness.ts";

describe("loadConfig", () => {
  it("defaults to the production API without a token", () => {
    expect(loadConfig({})).toMatchObject({ apiUrl: "https://api.resnitch.com", token: undefined });
  });

  it("accepts https anywhere and http on loopback only", () => {
    expect(loadConfig({ RESNITCH_API_URL: "https://staging.example/" }).apiUrl).toBe(
      "https://staging.example",
    );
    expect(loadConfig({ RESNITCH_API_URL: "http://localhost:8000" }).apiUrl).toBe(
      "http://localhost:8000",
    );
    expect(loadConfig({ RESNITCH_API_URL: "http://127.0.0.1:8000" }).apiUrl).toBe(
      "http://127.0.0.1:8000",
    );
    for (const bad of [
      "http://api.example",
      "file:///x",
      "https://x/api",
      "not a url",
      "https://u:p@x",
      "https://x/?a=1",
    ]) {
      expect(() => loadConfig({ RESNITCH_API_URL: bad })).toThrow(/RESNITCH_API_URL/);
    }
  });

  it("accepts personal access tokens only", () => {
    expect(loadConfig({ RESNITCH_TOKEN: testToken }).token).toBe(testToken);
    expect(loadConfig({ RESNITCH_TOKEN: "" }).token).toBeUndefined();
    for (const bad of ["eyJhbGciOi.jwt.value", "rsn_pat_short", `${testToken} `]) {
      expect(() => loadConfig({ RESNITCH_TOKEN: bad })).toThrow(/personal access token/);
    }
  });
});

describe("the API client", () => {
  it("reports an unreachable API with its origin", async () => {
    const api = createApi({
      apiUrl: "https://api.test",
      token: undefined,
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await expect(api.searchListings({})).rejects.toThrow(
      "Cannot reach https://api.test: fetch failed",
    );
  });
});
