// The user's Cloudflare R2 bucket, reached through its S3 API. Photo posts park their images here, briefly, so
// TikTok, Instagram and Facebook can download them from the bucket's public custom domain.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../config.ts";
export { normalizeR2Public } from "../config.ts";
import { randomToken } from "../crypto.ts";
import { request } from "../http.ts";
import { signV4 } from "./sigv4.ts";

export interface R2Config { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string; publicUrl: string }

export const r2Configured = (c: R2Config = config.r2) =>
  Boolean(c.accountId && c.accessKeyId && c.secretAccessKey && c.bucket && c.publicUrl);

const sha256Hex = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const EMPTY_SHA = sha256Hex("");

export class R2Host {
  private c: R2Config;

  constructor(c: R2Config = config.r2) {
    this.c = c;
  }

  publicUrl(key: string): string {
    return `${this.c.publicUrl}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  private endpoint(key = ""): URL {
    const path = key ? `/${key.split("/").map(encodeURIComponent).join("/")}` : "";
    return new URL(`https://${this.c.accountId}.r2.cloudflarestorage.com/${encodeURIComponent(this.c.bucket)}${path}`);
  }

  private send(method: string, url: URL, opts: { body?: Uint8Array; headers?: Record<string, string>; okStatuses?: number[] } = {}) {
    const signed = signV4({
      method, url, headers: opts.headers ?? {}, payloadSha256: opts.body ? sha256Hex(opts.body) : EMPTY_SHA,
      accessKeyId: this.c.accessKeyId, secretAccessKey: this.c.secretAccessKey, region: "auto", service: "s3", now: new Date(),
    });
    delete signed.host; // fetch sets it from the URL, identically
    return request(url.href, { method, headers: signed, body: opts.body as BodyInit | undefined, okStatuses: opts.okStatuses });
  }

  /** Uploads a file and returns its public URL. */
  async put(key: string, path: string, contentType: string): Promise<string> {
    const body = new Uint8Array(readFileSync(path));
    await this.send("PUT", this.endpoint(key), { body, headers: { "content-type": contentType } });
    return this.publicUrl(key);
  }

  /** Deletes each key; one that's already gone is fine. */
  async remove(keys: string[]): Promise<void> {
    for (const key of keys) await this.send("DELETE", this.endpoint(key), { okStatuses: [404] });
  }

  async list(prefix: string): Promise<{ key: string; lastModified: number }[]> {
    const out: { key: string; lastModified: number }[] = [];
    let token: string | undefined;
    do {
      const url = this.endpoint();
      url.searchParams.set("list-type", "2");
      url.searchParams.set("prefix", prefix);
      if (token) url.searchParams.set("continuation-token", token);
      const xml = await (await this.send("GET", url)).text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = m[1].match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
        const at = m[1].match(/<LastModified>([\s\S]*?)<\/LastModified>/)?.[1];
        if (key) out.push({ key: unescapeXml(key), lastModified: at ? Date.parse(at) : 0 });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] : undefined;
      if (token) token = unescapeXml(token);
    } while (token);
    return out;
  }
}

const unescapeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Where photo posts park their images; nothing else in the bucket is ever touched. */
export const PHOTO_PREFIX = "freeposter/";
const SWEEP_AGE_MS = 48 * 3_600_000;

/** Deletes photo-post objects older than 48 hours (left behind by a crash or a lost cleanup). Returns how many. */
export async function sweepR2(host: R2Host, now = Date.now()): Promise<number> {
  const old = (await host.list(PHOTO_PREFIX)).filter((o) => now - o.lastModified > SWEEP_AGE_MS).map((o) => o.key);
  if (old.length) await host.remove(old);
  return old.length;
}

/** Puts a small file, reads it back from the public URL without credentials, and deletes it. Null when all of that works. */
export async function testR2(host: R2Host): Promise<string | null> {
  const key = `${PHOTO_PREFIX}test/${randomToken(12)}.txt`;
  const text = `FreePoster photo hosting check ${randomToken(8)}`;
  const dir = mkdtempSync(join(tmpdir(), "freeposter-r2-"));
  const file = join(dir, "check.txt");
  writeFileSync(file, text);
  let url: string;
  try {
    url = await host.put(key, file, "text/plain");
  } catch (err) {
    return `FreePoster couldn't upload to the bucket. Check the account ID, bucket name and API token. (${(err as Error).message.slice(0, 300)})`;
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  try {
    let body = "";
    let status = 0;
    try {
      const res = await fetch(url, { redirect: "follow" });
      status = res.status;
      body = await res.text();
    } catch (err) {
      return `R2_PUBLIC_URL doesn't serve the bucket: ${url} couldn't be opened (${(err as Error).message}).`;
    }
    if (status !== 200 || body !== text) return `R2_PUBLIC_URL doesn't serve the bucket: ${url} answered ${status}. Connect the custom domain to this bucket in Cloudflare.`;
    return null;
  } finally {
    try { await host.remove([key]); } catch {}
  }
}
