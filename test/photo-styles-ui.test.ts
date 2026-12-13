import "./isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const editor = readFileSync("public/overlay-editor.js", "utf8");

test("overlay editor has a photo mode that hides timing and exact preview", () => {
  assert.ok(editor.includes('opts.mode === "photo"'));
  assert.ok(editor.includes("function openOverlayEditor(style, onSaved, opts)"));
  // timing fields are only offered outside photo mode
  assert.match(editor, /photo \? "" : num\("Start \(s\)"/);
  assert.match(editor, /photo \? "" : num\("End \(s\)"/);
  assert.match(editor, /photo \? "" : num\("Fade \(s\)"/);
  assert.ok(editor.includes("data-oe-exact"));
  assert.ok(/\[data-oe-exact\]/.test(editor));
});

test("photo mode saves through opts.save with start 0, end null, fade 0", () => {
  assert.ok(editor.includes("opts.save("));
  assert.ok(editor.includes("l.start = 0; l.end = null; l.fadeSec = 0"));
  // the video style PUT is still there for the default path
  assert.ok(editor.includes('"/api/styles/" + encodeURIComponent(style.id) + "/layers"'));
});

test("photo mode draws opts.background behind the layers and takes opts.title", () => {
  assert.ok(editor.includes("opts.background"));
  assert.ok(editor.includes("opts.title"));
});

test("photo mode really hides the exact-preview controls (display:flex beats [hidden])", () => {
  assert.ok(editor.includes('el.hidden = true; el.style.display = "none"'));
});

test("photo mode normalizes timing on load, add and preset, as well as on save", () => {
  assert.ok(editor.includes("function slideLayer(r)"));
  assert.ok(editor.includes("it.l.start = 0; it.l.end = null; it.l.fadeSec = 0"));
  assert.ok(editor.includes("(style.layers || []).map(slideLayer)"));
  assert.ok(editor.includes("items.push(slideLayer(raw))"));
  assert.ok(editor.includes("l.start = 0; l.end = null; l.fadeSec = 0"));
});

// ---- Task 8: Photo Styles on the Editing Styles tab and in New Post → Photos ----

const html = readFileSync("public/index.html", "utf8");
const ps = (() => { try { return readFileSync("public/photo-styles.js", "utf8"); } catch { return ""; } })();
/** Runs the classic script against a bare window object and returns what it exposes. */
function loadPhotoStyles() {
  const win: Record<string, any> = {};
  new Function("window", ps)(win);
  return win.PhotoStyles;
}

test("index.html loads photo-styles.js after the overlay editor and has both mount points", () => {
  const editorAt = html.indexOf('<script src="/overlay-editor.js"></script>');
  const stylesAt = html.indexOf('<script src="/photo-styles.js"></script>');
  assert.ok(editorAt > 0 && stylesAt > editorAt);
  assert.ok(html.includes('id="photoStyles"'));
  assert.ok(html.includes('id="photoStyleBox"'));
  assert.ok(html.indexOf('id="photoStyleBox"') < html.indexOf('id="photoPicker"'), "the style box sits above the picker");
  assert.ok(html.includes("PhotoStyles.renderSection("));
  assert.ok(html.includes("PhotoStyles.renderPostPanel("));
});

test("photo-styles.js has the verbatim UI copy and calls the job routes", () => {
  for (const s of ["Use a Photo Style", "Make slides", "Edit again", "Use these", "Save as new style", "Cancel",
    "Waiting for the graphics card (a campaign video is rendering)",
    "Set a WanGP image-edit model in Setup to use Edited image.",
    "Slides using a specific image were saved as Original photo.",
    "/api/photo-styles/make", "/cancel", "/use", "Zoom of slide", "Original photo", "Edited image", "+ Add slide", "Edit overlays"]) {
    assert.ok(ps.includes(s), s);
  }
  assert.ok(ps.includes('mode: "photo"'), "opens the overlay editor in photo mode");
  assert.ok(ps.includes("background: null"), "the style form's editor has no background");
  assert.ok(ps.includes("1000"), "polls every second");
  assert.equal(ps.split('method: "PUT"').length - 1, 1, "only the style form saves an existing style");
});

test("PhotoStyles exposes renderSection and renderPostPanel", () => {
  const P = loadPhotoStyles();
  assert.equal(typeof P.renderSection, "function");
  assert.equal(typeof P.renderPostPanel, "function");
});

test("slide sources: the post panel offers image resources, the style form doesn't", () => {
  const { sourceOptions } = loadPhotoStyles().helpers;
  const slides = [{ source: { kind: "edited" }, layers: [] }, { source: { kind: "zoom", of: 0, percent: 50 }, layers: [] }];
  const images = [{ id: 7, tag: "cake<b>", name: "Cake", kind: "image" }];
  const post = sourceOptions(slides, 1, images);
  const style = sourceOptions(slides, 1, null);
  for (const h of [post, style]) {
    assert.ok(h.includes("Edited image") && h.includes("Original photo") && h.includes("Zoom of slide 1"));
    assert.ok(!h.includes("Zoom of slide 2"), "only earlier slides can be zoomed");
  }
  assert.ok(post.includes('value="res:7"') && post.includes("@cake&lt;b&gt;"), "image resources, escaped");
  assert.ok(!style.includes("res:"), "a saved style can't hold a specific image");
  assert.ok(!sourceOptions(slides, 0, null).includes("Zoom of slide"), "the first slide can't be a zoom");
});

test("Save as new style turns specific images into Original photo and drops previews", () => {
  const { styleSlides } = loadPhotoStyles().helpers;
  const out = styleSlides([
    { source: { kind: "edited" }, layers: [], preview: "/x" },
    { source: { kind: "resource", resourceId: 3 }, layers: [{ type: "text" }], preview: "/y" },
  ]);
  assert.equal(out.changed, true);
  assert.deepEqual(out.slides, [{ source: { kind: "edited" }, layers: [] }, { source: { kind: "original" }, layers: [{ type: "text" }] }]);
  assert.equal(styleSlides([{ source: { kind: "original" }, layers: [] }]).changed, false);
});

test("moving or removing slides keeps each zoom pointing at the same earlier slide", () => {
  const { moveSlide, removeSlide } = loadPhotoStyles().helpers;
  const a = { source: { kind: "edited" }, layers: [] };
  const b = { source: { kind: "original" }, layers: [] };
  const z = { source: { kind: "zoom", of: 1, percent: 40 }, layers: [] };
  const moved = moveSlide([a, b, z], 0, 1); // b, a, z: z still zooms b, now slide 0
  assert.deepEqual(moved.map((s: any) => s.source), [{ kind: "original" }, { kind: "edited" }, { kind: "zoom", of: 0, percent: 40 }]);
  // a zoom can't come before what it zooms: it falls back to the original photo
  const up = moveSlide([a, b, z], 2, 1);
  assert.deepEqual(up[1].source, { kind: "original" });
  const gone = removeSlide([a, b, z], 1);
  assert.deepEqual(gone[1].source, { kind: "original" });
  assert.deepEqual(removeSlide([a, b, z], 0)[1].source, { kind: "zoom", of: 0, percent: 40 });
});

test("Setup says a blank image-edit model uses qwen_image_edit_plus2_20B when WanGP has it", () => {
  const line = html.split("\n").find((l) => l.includes('wangpPicker("WANGP_IMAGE_EDIT_MODEL"')) ?? "";
  assert.ok(line.includes("qwen_image_edit_plus2_20B"), line);
});

test("Setup has a text-to-image model slot whose blank uses flux_krea when WanGP has it", () => {
  const line = html.split("\n").find((l) => l.includes('wangpPicker("WANGP_IMAGE_MODEL", "image"')) ?? "";
  assert.ok(line.includes("flux_krea"), line || "no WANGP_IMAGE_MODEL picker");
});

test("docs mention Photo Styles", () => {
  assert.ok(readFileSync("README.md", "utf8").includes("Photo Style"));
  assert.ok(/Photo Styles are window-only too/.test(readFileSync("docs/agents.md", "utf8")));
});

/** The source of one function in photo-styles.js, up to the next top-level-in-IIFE function. */
function fnBody(name: string): string {
  const at = ps.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `function ${name} not found`);
  const next = ps.indexOf("\n  function ", at + 1);
  const nextAsync = ps.indexOf("\n  async function ", at + 1);
  const ends = [next, nextAsync].filter((i) => i > 0);
  return ps.slice(at, ends.length ? Math.min(...ends) : undefined);
}

test("Use these calls /use once per job; a failed pick retries without adding the slides again", () => {
  const body = fnBody("useThese");
  assert.ok(body.includes("/use"));
  assert.match(body, /if \(!used\b|used = panel\.used/);
  assert.ok(body.includes("panel.used = { jobId: job.id"), "remembers the job's resources");
  assert.ok(fnBody("drawJob").includes("panel.used.picked"), "Use these is hidden once the slides were picked");
});

test("dropping a job that hasn't settled cancels it on the server", () => {
  const body = fnBody("dropJob");
  assert.ok(body.includes("/cancel"));
  assert.ok(body.includes("SETTLED.includes"));
});

test("polling shows errors instead of retrying silently", () => {
  const body = fnBody("poll");
  assert.ok(body.includes("panel.msg = err.message"));
});

test("Edit overlays draws over the slide's image before overlays (the pre route), not the made slide", () => {
  assert.ok(ps.includes('"/pre/"'));
  const editor = ps.slice(ps.indexOf("title: \"Slide \" + (i + 1) + \" overlays (this post only)\""));
  assert.match(editor.slice(0, 300), /\.pre\b/);
});

// ---- Final review: Use these can't add slides that no longer match the panel ----

const STALE = "You changed the slides. Make slides again to use your changes.";

test("a ready job goes stale when the slides or prompt change: Use these and Edit again hide, and the panel says why", () => {
  assert.ok(ps.includes(STALE), "verbatim message");
  const mount = fnBody("mountPost");
  // the post panel's onChange and the prompt input both mark the job stale
  assert.match(mount, /onChange: \(\) => \{[^}]*markStale\(\)/);
  assert.match(mount, /"#psPostPrompt"\)\.addEventListener\("input", \(e\) => \{[^}]*markStale\(\)/);
  const draw = fnBody("drawJob");
  assert.match(draw, /"#psUseThese"\)\.hidden = [^;]*stale/);
  assert.match(draw, /"#psAgain"\)\.hidden = [^;]*stale/);
  assert.match(draw, /"#psStale"\)\.hidden = !\(ready && stale\)/);
});

test("a stale job can't be used by any path, and making slides again clears it", () => {
  // useThese refuses a stale job (a click, or a retry after a failed pick)
  assert.match(fnBody("useThese"), /if \(!job \|\| job\.state !== "ready" \|\| isStale\(\)\) return;/);
  // make remembers which edit of the panel it sent, so a change made while it was on its way still counts
  const make = fnBody("make");
  assert.ok(make.includes("const edits = panel.edits"));
  assert.ok(make.includes("panel.jobEdits = edits"));
  // a job made from older slides doesn't hand its pre-overlay images to slides that changed since
  assert.match(fnBody("setJob"), /!isStale\(\)/);
});

test("a slide whose source changed drops the pre-overlay image it was given, and so do zooms of it", () => {
  const { clearChangedPre, moveSlide } = loadPhotoStyles().helpers;
  const withPre = (source: any, pre: string) => {
    const s: any = { source, layers: [], pre };
    s.preKey = JSON.stringify(source);
    return s;
  };
  const slides = [
    withPre({ kind: "edited" }, "/pre/0"),
    withPre({ kind: "original" }, "/pre/1"),
    withPre({ kind: "zoom", of: 0, percent: 50 }, "/pre/2"),
    withPre({ kind: "zoom", of: 1, percent: 50 }, "/pre/3"),
  ];
  // nothing changed: every slide keeps its image
  clearChangedPre(slides);
  assert.deepEqual(slides.map((s: any) => s.pre), ["/pre/0", "/pre/1", "/pre/2", "/pre/3"]);
  // slide 1 now uses the edit, slide 4's zoom % changed: both lose theirs; slide 3 zooms an unchanged slide 1
  slides[0].source = { kind: "original" };
  slides[3].source.percent = 70;
  clearChangedPre(slides);
  assert.deepEqual(slides.map((s: any) => s.pre), [undefined, "/pre/1", undefined, undefined],
    "slide 3 zooms slide 1, whose image changed");
  // moving a slide keeps its image with it (copySlide carries pre and preKey)
  const moved = moveSlide([withPre({ kind: "edited" }, "/a"), withPre({ kind: "original" }, "/b")], 1, 0);
  clearChangedPre(moved);
  assert.deepEqual(moved.map((s: any) => s.pre), ["/b", "/a"]);
  // a zoom that falls back to Original photo after a move loses its zoom image
  const z = moveSlide([withPre({ kind: "edited" }, "/a"), withPre({ kind: "zoom", of: 0, percent: 50 }, "/z")], 1, 0);
  clearChangedPre(z);
  assert.equal(z[0].pre, undefined);
});
