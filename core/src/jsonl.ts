import { createReadStream } from "node:fs";

/**
 * Split strictly on `\n` (stripping a single trailing `\r`).
 * Do not use `node:readline`, which splits on bare `\r` inside JSON string values.
 */
export async function forEachJsonlLine(
  stream: AsyncIterable<string | Buffer>,
  onLine: (line: string) => void | boolean | Promise<void | boolean>,
): Promise<void> {
  let buf = "";
  for await (const chunk of stream) {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) {
        const stop = await onLine(line);
        if (stop === false) return;
      }
    }
  }
  if (buf.length > 0) {
    if (buf.endsWith("\r")) buf = buf.slice(0, -1);
    if (buf.length > 0) await onLine(buf);
  }
}

export async function readJsonlFile(
  filePath: string,
  onLine: (line: string) => void | boolean | Promise<void | boolean>,
): Promise<void> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  try {
    await forEachJsonlLine(stream, onLine);
  } finally {
    stream.destroy();
  }
}
