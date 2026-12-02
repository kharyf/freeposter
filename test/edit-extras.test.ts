import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { applyExtras, audioMixGraph, extrasFilterGraph, extrasOf, hasMediaExtras } from "../src/edit/extras.ts";
import { parseLayers } from "../src/edit/overlays/layers.ts";
import { DEFAULT_EDIT, type EditSettings, type ResourceUse } from "../src/edit/settings.ts";
import { probe } from "../src/media.ts";
import { landscape60, makeVideo, tmp, whiteInBand, verticalSilent } from "./helpers.ts";

const use = (tag: string, kind: ResourceUse["kind"], path: string, as: ResourceUse["as"]): ResourceUse => ({ id: 1, tag, kind, path, sha256: "x", as });
const NONE = { music: null, overlay: null, endClip: null, context: "", layers: [], notes: [] };
const sine = (seconds: number) => makeVideo(tmp(), `sine${seconds}.mp3`, ["-f", "lavfi", "-i", "sine=frequency=330", "-t", String(seconds)]);
const png = () => makeVideo(tmp(), "logo.png", ["-f", "lavfi", "-i", "color=red:s=300x100", "-frames:v", "1"]);

test("extrasFilterGraph spells the music, the logo and the end clip", () => {
  const all = extrasFilterGraph({ videoSec: 10, hasAudio: true, music: true, overlay: true, endClip: { hasAudio: true, sec: 3 } });
  assert.match(all, /sidechaincompress/);
  assert.match(all, /overlay=x=main_w-overlay_w-40:y=140/);
  assert.match(all, /concat=n=2/);
  assert.match(all, /volume=0\.25/);
  assert.match(all, /afade=t=out:st=9.000:d=1/);
  const logoOnly = extrasFilterGraph({ videoSec: 10, hasAudio: true, music: false, overlay: true, endClip: null });
  assert.doesNotMatch(logoOnly, /amix/);
  assert.doesNotMatch(logoOnly, /concat/);
  assert.match(audioMixGraph({ speechIn: null, musicIn: "[1:a]", sec: 5 }), /\[aout\]$/);
});

test("extrasOf picks roles and builds the context", async () => {
  const s = {
    ...DEFAULT_EDIT, instructions: "Be brief",
    resources: [use("song", "audio", "/s.mp3", "music"), use("logo", "image", "/l.png", "overlay"), use("end", "video", "/e.mp4", "clip"), use("n", "text", "/n.txt", "context")],
  };
  const e = await extrasOf(s, () => "x".repeat(7000), 10);
  assert.deepEqual([e.music, e.overlay, e.endClip], ["/s.mp3", "/l.png", "/e.mp4"]);
  assert.equal(e.context.length, 6000);
  assert.ok(e.context.startsWith("Be brief\n\n"));
  assert.equal(hasMediaExtras(e), true);
  const none = await extrasOf(DEFAULT_EDIT, () => "", 10);
  assert.equal(hasMediaExtras(none), false);
  assert.equal(none.context, "");
});

test("music loops when short and is trimmed when long", async () => {
  const base = landscape60(tmp(), 4);
  for (const len of [1.5, 10]) {
    const out = join(tmp(), "out.mp4");
    const r = await applyExtras(base, out, { ...NONE, music: sine(len) });
    assert.ok(Math.abs(r.durationSec - 4) < 0.1, `music ${len}s gave ${r.durationSec}s`);
    assert.equal((await probe(out)).hasAudio, true);
  }
});

test("a logo and an end clip", async () => {
  const base = verticalSilent(tmp(), 4);
  const end = verticalSilent(tmp(), 2);
  const out = join(tmp(), "out.mp4");
  const r = await applyExtras(base, out, { ...NONE, overlay: png(), endClip: end });
  assert.ok(Math.abs(r.durationSec - 6) < 0.15, `${r.durationSec}`);
  const p = await probe(out);
  assert.deepEqual([p.width, p.height], [1080, 1920]);
  assert.equal(p.hasAudio, true);
});

test("an extras pass is cancelled by its signal", async () => {
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(applyExtras(verticalSilent(tmp(), 2), join(tmp(), "o.mp4"), { ...NONE, overlay: png() }, { signal: ctl.signal }), /cancelled/);
  writeFileSync(join(tmp(), "x"), "");
});

const withText = (text = "HELLO", more: object = {}): EditSettings => ({ ...DEFAULT_EDIT, layers: parseLayers([{ type: "text", text, ...more }]) });

test("extrasOf resolves layers, and layers alone count as media extras", async () => {
  const e = await extrasOf(withText("{cta}"), () => "", 10);
  assert.equal(e.layers.length, 0);
  assert.deepEqual(e.notes, ["overlay text cta was not given, so its layer was left out"]);
  assert.equal(hasMediaExtras(e), false);
  const ok = await extrasOf(withText(), () => "", 10);
  assert.equal(ok.layers.length, 1);
  assert.equal(hasMediaExtras(ok), true);
  assert.equal(hasMediaExtras(await extrasOf(DEFAULT_EDIT, () => "", 10)), false);
});

test("extrasFilterGraph draws layers before the logo", async () => {
  const { layers } = await extrasOf(withText(), () => "", 10);
  const g = extrasFilterGraph({ videoSec: 10, hasAudio: true, music: false, overlay: true, endClip: null, layers: { steps: layers, assFiles: ["/tmp/a.ass"] } });
  assert.match(g, /ass=filename=/);
  assert.match(g, /overlay=x=/);
  assert.ok(g.indexOf("ass=filename=") >= 0 && g.indexOf("ass=filename=") < g.indexOf("overlay=x=main_w-overlay_w-40"));
  // no layers: the graph is the one it always was
  const plain = extrasFilterGraph({ videoSec: 10, hasAudio: true, music: false, overlay: true, endClip: null });
  assert.doesNotMatch(plain, /ass=/);
  assert.equal(plain, extrasFilterGraph({ videoSec: 10, hasAudio: true, music: false, overlay: true, endClip: null, layers: null }));
});

test("applyExtras with only layers", async () => {
  const base = verticalSilent(tmp(), 3);
  const out = join(tmp(), "out.mp4");
  const e = await extrasOf(withText("HELLO", { size: 300, outline: 0, anchor: "center" }), () => "", 3);
  const r = await applyExtras(base, out, e);
  assert.ok(Math.abs(r.durationSec - 3) < 0.1, `${r.durationSec}`);
  const p = await probe(out);
  assert.deepEqual([p.width, p.height], [1080, 1920]);
  assert.equal(whiteInBand(base, 1, 960), false, "the test pattern has no white there already");
  assert.ok(whiteInBand(out, 1, 960), "the white text is drawn across the middle");
  assert.deepEqual(readdirSync(join(out, "..")).filter((f) => f.endsWith(".ass")), [], "ass files cleaned up");
});

test("extrasFilterGraph numbers the layers' pictures after the other inputs and keeps them off the end clip", async () => {
  const { layers: text } = await extrasOf(withText(), () => "", 10);
  const [pic] = parseLayers([{ type: "image", asset: "a".repeat(64) }]);
  const steps = [...text, { kind: "image" as const, path: "/p.png", layer: pic as any, w: 100, h: 100 }];
  const g = extrasFilterGraph({ videoSec: 10, hasAudio: true, music: true, overlay: true, endClip: { hasAudio: true, sec: 3 }, layers: { steps, assFiles: ["/tmp/a.ass"] } });
  // music 1, logo 2, end clip 3, so the picture is input 4
  assert.match(g, /\[4:v\]format=rgba/);
  const parts = g.split(";");
  const at = (re: RegExp) => parts.findIndex((p) => re.test(p));
  const lastLayer = at(/overlay=x=\d+:y=\d+:enable/);
  const logo = at(/overlay=x=main_w-overlay_w-40/);
  const concat = at(/concat=n=2/);
  assert.ok(lastLayer >= 0 && lastLayer < logo && logo < concat);
  // the logo's output is what the concat takes as the main video
  const logoOut = /\[(\w+)\]$/.exec(parts[logo])![1];
  assert.ok(parts[concat].startsWith(`[${logoOut}][amain][ev]`), parts[concat]);
  // the end clip goes through the frame fit only
  assert.match(parts[at(/^\[3:v\]/)], /^\[3:v\]scale=1080:1920.*\[ev\]$/);
  assert.ok(!/(ass=|enable=)/.test(parts[at(/^\[3:v\]/)]));
});
