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
