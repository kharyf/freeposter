import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { normalizeR2Public, R2Host, r2Configured, sweepR2, testR2 } from "../src/hosting/r2.ts";
import { signV4 } from "../src/hosting/sigv4.ts";
import { mockFetch, tmp } from "./helpers.ts";

const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const r2 = { accountId: "acct", accessKeyId: "key", secretAccessKey: "secret", bucket: "bucket", publicUrl: "https://media.example.com" };

test("signV4 matches AWS's documented GET example", () => {
  const h = signV4({
    method: "GET",
    url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
    headers: { range: "bytes=0-9" },
    payloadSha256: EMPTY_SHA,
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
    service: "s3",
    now: new Date("2013-05-24T00:00:00Z"),
  });
  assert.match(h.authorization, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,/);
  assert.match(h.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  assert.equal(h["x-amz-date"], "20130524T000000Z");
});

test("R2Host.put PUTs to the account endpoint and returns the public URL", async () => {
  const file = join(tmp(), "a.jpg");
  writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
  const m = mockFetch(() => new Response(null, { status: 200 }));
  try {
    const url = await new R2Host(r2).put("freeposter/abc/0.jpg", file, "image/jpeg");
    assert.equal(url, "https://media.example.com/freeposter/abc/0.jpg");
    assert.equal(m.calls.length, 1);
    assert.equal(m.calls[0].method, "PUT");
    assert.equal(m.calls[0].url, "https://acct.r2.cloudflarestorage.com/bucket/freeposter/abc/0.jpg");
    assert.equal(m.calls[0].headers["content-type"], "image/jpeg");
    assert.match(m.calls[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=key\/\d{8}\/auto\/s3\/aws4_request/);
  } finally {
    m.restore();
  }
});

test("R2Host.remove sends one DELETE per key and ignores 404", async () => {
  const m = mockFetch((url) => new Response(null, { status: url.endsWith("/b.jpg") ? 404 : 204 }));
  try {
    await new R2Host(r2).remove(["freeposter/x/a.jpg", "freeposter/x/b.jpg"]);
    assert.deepEqual(m.calls.map((c) => `${c.method} ${c.url}`), [
      "DELETE https://acct.r2.cloudflarestorage.com/bucket/freeposter/x/a.jpg",
      "DELETE https://acct.r2.cloudflarestorage.com/bucket/freeposter/x/b.jpg",
    ]);
  } finally {
    m.restore();
  }
});

const listXml = (keys: [string, string][], next?: string) => `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult><Name>bucket</Name>${keys.map(([k, d]) => `<Contents><Key>${k}</Key><LastModified>${d}</LastModified><Size>3</Size></Contents>`).join("")}
<IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</ListBucketResult>`;

test("R2Host.list parses ListObjectsV2 XML and follows NextContinuationToken", async () => {
  const m = mockFetch((url) => new Response(
    url.includes("continuation-token=tok")
      ? listXml([["freeposter/b/0.jpg", "2026-11-02T00:00:00.000Z"]])
      : listXml([["freeposter/a/0.jpg", "2026-11-01T00:00:00.000Z"]], "tok"),
    { status: 200 },
  ));
  try {
    const items = await new R2Host(r2).list("freeposter/");
    assert.deepEqual(items, [
      { key: "freeposter/a/0.jpg", lastModified: Date.parse("2026-11-01T00:00:00.000Z") },
      { key: "freeposter/b/0.jpg", lastModified: Date.parse("2026-11-02T00:00:00.000Z") },
    ]);
    assert.match(m.calls[0].url, /^https:\/\/acct\.r2\.cloudflarestorage\.com\/bucket\?list-type=2&prefix=freeposter%2F$/);
  } finally {
    m.restore();
  }
});

test("normalizeR2Public refuses http and *.r2.dev", () => {
  assert.equal(normalizeR2Public("https://media.example.com/"), "https://media.example.com");
  assert.equal(normalizeR2Public("http://media.example.com"), "");
  assert.equal(normalizeR2Public("https://pub-123.r2.dev"), "");
  assert.equal(normalizeR2Public("not a url"), "");
});

test("r2Configured is false while any value is blank", () => {
  assert.equal(r2Configured(r2), true);
  assert.equal(r2Configured({ ...r2, bucket: "" }), false);
  assert.equal(r2Configured({ ...r2, publicUrl: "" }), false);
});

test("sweepR2 deletes only freeposter/ objects older than 48h", async () => {
  const now = Date.parse("2026-11-28T12:00:00Z");
  const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const m = mockFetch((url, init) => init.method === "DELETE"
    ? new Response(null, { status: 204 })
    : new Response(listXml([["freeposter/a/0.jpg", ago(1)], ["freeposter/b/0.jpg", ago(49)], ["freeposter/c/0.jpg", ago(72)]]), { status: 200 }));
  try {
    const n = await sweepR2(new R2Host(r2), now);
    assert.equal(n, 2);
    assert.match(m.calls[0].url, /prefix=freeposter%2F/);
    assert.deepEqual(m.calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/bucket/")[1]), ["freeposter/b/0.jpg", "freeposter/c/0.jpg"]);
  } finally {
    m.restore();
  }
});

test("testR2 passes when the public URL serves what was put, and cleans up", async () => {
  let stored = "";
  const m = mockFetch(async (url, init) => {
    if (init.method === "PUT") { stored = Buffer.from(init.body as Uint8Array).toString(); return new Response(null, { status: 200 }); }
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    return new Response(stored, { status: 200 });
  });
  try {
    assert.equal(await testR2(new R2Host(r2)), null);
    const pub = m.calls.find((c) => c.url.startsWith("https://media.example.com/"));
    assert.ok(pub && !pub.headers.authorization, "the public URL is fetched without credentials");
    assert.ok(m.calls.some((c) => c.method === "DELETE"));
  } finally {
    m.restore();
  }
});

test("testR2 reports a public URL that doesn't serve the object", async () => {
  const m = mockFetch((url, init) => url.startsWith("https://media.example.com/") ? new Response("nope", { status: 404 }) : new Response(null, { status: init.method === "DELETE" ? 204 : 200 }));
  try {
    assert.match((await testR2(new R2Host(r2))) ?? "", /R2_PUBLIC_URL doesn't serve the bucket/);
    assert.ok(m.calls.some((c) => c.method === "DELETE"), "the test object is removed even when the check fails");
  } finally {
    m.restore();
  }
});

test("testR2 reports refused credentials", async () => {
  const m = mockFetch(() => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }));
  try {
    assert.match((await testR2(new R2Host(r2))) ?? "", /couldn't upload to the bucket/);
  } finally {
    m.restore();
  }
});
