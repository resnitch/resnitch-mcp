import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createApi } from "../src/api.ts";
import type { Vault } from "../src/auth/vault.ts";
import { createServer, type Deps } from "../src/server.ts";
import type { FakeApi } from "./fake-api.ts";

export const testToken = `rsn_pat_${"a".repeat(43)}`;

export type Called = { isError: boolean; text: string; data: unknown };

/** Connects an SDK client to a server whose API is the fake. */
export async function connect(
  fake: FakeApi,
  options: { token?: string; home?: string; cwd?: string; clientName?: string } = {},
) {
  const api = createApi({ apiUrl: "https://api.test", token: options.token, fetch: fake.fetch });
  const deps: Deps = {
    api,
    home: options.home ?? "/nonexistent",
    cwd: options.cwd ?? "/nonexistent",
  };
  const server = createServer(deps);
  const client = new Client({ name: options.clientName ?? "unit", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    async call(name: string, args: Record<string, unknown> = {}): Promise<Called> {
      const result = await client.callTool({ name, arguments: args });
      const block = result.content[0];
      const text = block?.type === "text" ? block.text : "";
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
      return { isError: result.isError === true, text, data };
    },
    close: () => client.close(),
  };
}

/** A keychain in memory, counting reads. */
export function memoryVault(): Vault & { items: Map<string, string>; reads: number } {
  const items = new Map<string, string>();
  const vault = {
    name: "a test vault",
    items,
    reads: 0,
    get: (account: string) => {
      vault.reads++;
      return Promise.resolve(items.get(account));
    },
    set: (account: string, secret: string) => {
      items.set(account, secret);
      return Promise.resolve();
    },
    delete: (account: string) => {
      items.delete(account);
      return Promise.resolve();
    },
  };
  return vault;
}
