// The file a review is about: the master, the exact file every platform will upload, made once and never re-encoded.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { render } from "../media.ts";

export async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/** The platform render of a review's video: what the runner uploads, byte for byte. */
export async function makeMaster(source: string, key: string, dir: string): Promise<{ path: string; sha256: string; size: number; durationSec: number }> {
  const out = await render(source, `master-${key}`, dir);
  return { path: out.path, sha256: await hashFile(out.path), size: out.size, durationSec: out.probe.durationSec };
}
