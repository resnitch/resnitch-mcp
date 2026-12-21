/** Reads a response body into memory, failing as soon as it passes max bytes. */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  what: string,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.length;
    if (size > max) {
      throw new Error(`${what} is larger than ${String(max)} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
