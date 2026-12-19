// Photo Styles: saved carousel recipes, each a WanGP image-edit prompt plus slides (an image source and the overlays drawn
// on it). renderSection draws them on the Editing Styles tab; renderPostPanel uses one on a photo in New Post → Photos.
// A classic script, like overlay-library.js; "Edit overlays" needs window.openOverlayEditor (overlay-editor.js).
// Changes made in the post panel are for that post only: it never saves the style it started from.
(function (root) {
  const API = "/api/photo-styles";
  const MAX_SLIDES = 35;
  const POLL_MS = 1000;
  const SETTLED = ["ready", "failed", "cancelled"];
  const NO_MODEL = "Set a WanGP image-edit model in Setup to use Edited image.";
  const WAITING = "Waiting for the graphics card (a campaign video is rendering)";
  const SAVED_AS_ORIGINAL = "Slides using a specific image were saved as Original photo.";
  const STALE = "You changed the slides. Make slides again to use your changes.";
  const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ESCAPES[c]);
  }

  /** fetch that resolves to the JSON body, or throws an Error with the server's plain message (and .status). */
  async function request(url, init) {
    const res = await fetch(url, init);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body.error || "Something went wrong (" + res.status + ").");
      err.status = res.status;
      throw err;
    }
    return body;
  }
  const post = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  // ---- slides: pure helpers (test/photo-styles-ui.test.ts runs them) ----

  function copySlide(s) {
    const out = { source: Object.assign({}, s.source), layers: (s.layers || []).map((l) => Object.assign({}, l)) };
    if (s.pre) { out.pre = s.pre; out.preKey = s.preKey; }
    return out;
  }

  /** A slide's pre-overlay image (from the last made slides) is kept for the overlay editor's background only while
   *  the slide still shows what it showed then: one whose source (or zoom %) changed drops it, and so does a zoom of
   *  a slide that dropped its own. Zooms only look at earlier slides, so one pass in order catches chains. */
  function clearChangedPre(slides) {
    slides.forEach((s) => {
      if (!s.pre) return;
      const zoomOfChanged = s.source.kind === "zoom" && !(slides[s.source.of] && slides[s.source.of].pre);
      if (s.preKey !== JSON.stringify(s.source) || zoomOfChanged) { delete s.pre; delete s.preKey; }
    });
  }

  function sourceValue(src) {
    if (src.kind === "zoom") return "zoom:" + src.of;
    if (src.kind === "resource") return "res:" + src.resourceId;
    return src.kind;
  }

  function sourceFromValue(v, old) {
    if (v.startsWith("zoom:")) return { kind: "zoom", of: Number(v.slice(5)), percent: old.kind === "zoom" ? old.percent : 50 };
    if (v.startsWith("res:")) return { kind: "resource", resourceId: Number(v.slice(4)) };
    return { kind: v === "edited" ? "edited" : "original" };
  }

  function sourceLabel(src) {
    if (src.kind === "edited") return "Edited image";
    if (src.kind === "zoom") return "Zoom of slide " + (src.of + 1) + " (" + src.percent + "%)";
    if (src.kind === "resource") return "A specific image";
    return "Original photo";
  }

  /** The <option>s for slide i's source. images: the set's image resources (post panel), or null (a saved style can't hold one). */
  function sourceOptions(slides, i, images) {
    const cur = sourceValue(slides[i].source);
    const opt = (v, label) => '<option value="' + esc(v) + '"' + (v === cur ? " selected" : "") + ">" + esc(label) + "</option>";
    let h = opt("edited", "Edited image") + opt("original", "Original photo");
    for (let j = 0; j < i; j++) h += opt("zoom:" + j, "Zoom of slide " + (j + 1));
    if (images) {
      for (const r of images) h += opt("res:" + r.id, "@" + r.tag);
      if (cur.startsWith("res:") && !images.some((r) => "res:" + r.id === cur)) h += opt(cur, "An image no longer in this account set");
    }
    return h;
  }

  /** Slides in a new order (order[new] = old index). A zoom keeps zooming the same slide, or becomes Original photo
   *  when that slide is gone or no longer earlier. */
  function reorder(slides, order) {
    const at = new Map(order.map((old, n) => [old, n]));
    return order.map((old, n) => {
      const s = copySlide(slides[old]);
      if (s.source.kind === "zoom") {
        const target = at.get(s.source.of);
        s.source = target !== undefined && target < n ? { kind: "zoom", of: target, percent: s.source.percent } : { kind: "original" };
      }
      return s;
    });
  }
  function moveSlide(slides, from, to) {
    const order = slides.map((_, i) => i);
    order.splice(to, 0, order.splice(from, 1)[0]);
    return reorder(slides, order);
  }
  function removeSlide(slides, i) {
    return reorder(slides, slides.map((_, j) => j).filter((j) => j !== i));
  }

  /** What the server takes: source and layers only. */
  const payloadSlides = (slides) => slides.map((s) => ({ source: s.source, layers: s.layers }));

  /** Slides fit to save as a style: a specific image becomes Original photo. */
  function styleSlides(slides) {
    let changed = false;
    const out = slides.map((s) => {
      if (s.source.kind !== "resource") return { source: Object.assign({}, s.source), layers: s.layers };
      changed = true;
      return { source: { kind: "original" }, layers: s.layers };
    });
    return { slides: out, changed };
  }

  const usesEdit = (slides) => slides.some((s) => s.source.kind === "edited");

  // ---- the slide cards, shared by the style form and the post panel ----

  /** Draws editable slide cards into el. o: { slides, images: () => list | null, editor: (i) => { title, background },
   *  onChange: () => void }. Returns { slides, draw }; .slides is the current list. */
  function slideList(el, o) {
    const list = { slides: o.slides, draw };
    function draw() {
      const images = o.images();
      const n = list.slides.length;
      el.innerHTML = '<ol class="ps-slides">' + list.slides.map((s, i) => '<li class="ps-slide" data-i="' + i + '">' +
        '<div class="ps-slide-head"><strong>Slide ' + (i + 1) + "</strong>" +
        '<button type="button" data-ps-move="-1" aria-label="Move slide ' + (i + 1) + ' earlier"' + (i === 0 ? " disabled" : "") + ">↑</button>" +
        '<button type="button" data-ps-move="1" aria-label="Move slide ' + (i + 1) + ' later"' + (i === n - 1 ? " disabled" : "") + ">↓</button>" +
        '<button type="button" data-ps-remove aria-label="Remove slide ' + (i + 1) + '"' + (n === 1 ? " disabled" : "") + ">Remove</button></div>" +
        '<label>Image <select data-ps-source aria-label="Image for slide ' + (i + 1) + '">' + sourceOptions(list.slides, i, images) + "</select></label>" +
        (s.source.kind === "zoom"
          ? '<label>Zoom (%) <input type="number" min="10" max="100" step="1" value="' + esc(s.source.percent) + '" data-ps-percent></label>' +
            '<div class="muted">The middle ' + esc(s.source.percent) + "% of slide " + (s.source.of + 1) + ", before its overlays, filling the slide.</div>"
          : "") +
        '<button type="button" data-ps-overlays>Edit overlays' + (s.layers.length ? " (" + s.layers.length + ")" : "") + "</button>" +
        "</li>").join("") + "</ol>" +
        '<button type="button" data-ps-add' + (n >= MAX_SLIDES ? " disabled" : "") + ">+ Add slide</button>" +
        (n >= MAX_SLIDES ? ' <span class="muted">A carousel takes at most ' + MAX_SLIDES + " slides.</span>" : "");
    }
    function set(slides) { list.slides = slides; draw(); o.onChange(); }
    const indexOf = (e) => { const card = e.target.closest("[data-i]"); return card ? Number(card.dataset.i) : -1; };
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-ps-add]")) return set(list.slides.map(copySlide).concat([{ source: { kind: "original" }, layers: [] }]));
      const i = indexOf(e);
      if (i < 0) return;
      const mv = e.target.closest("[data-ps-move]");
      if (mv) return set(moveSlide(list.slides, i, i + Number(mv.dataset.psMove)));
      if (e.target.closest("[data-ps-remove]")) return set(removeSlide(list.slides, i));
      if (e.target.closest("[data-ps-overlays]")) {
        const slide = list.slides[i];
        const ed = o.editor(i);
        root.openOverlayEditor({ name: ed.title, layers: slide.layers }, null, {
          mode: "photo", title: ed.title, background: ed.background,
          save: (layers) => {
            const at = list.slides.indexOf(slide);
            if (at >= 0) { list.slides[at].layers = layers; draw(); o.onChange(); }
            return Promise.resolve(layers);
          },
        });
      }
    });
    el.addEventListener("change", (e) => {
      const i = indexOf(e);
      if (i < 0) return;
      if (e.target.matches("[data-ps-source]")) {
        const slides = list.slides.map(copySlide);
        slides[i].source = sourceFromValue(e.target.value, slides[i].source);
        return set(slides);
      }
      if (e.target.matches("[data-ps-percent]")) {
        const p = Math.min(100, Math.max(10, Math.round(Number(e.target.value)) || 50));
        list.slides[i].source.percent = p;
        draw();
        o.onChange();
      }
    });
    // In New Post the cards sit inside the post form: Enter in a field must not post it.
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) e.preventDefault(); });
    draw();
    return list;
  }

  // ---- the styles, shared by both views ----

  let data = null; // { styles, editModel }
  function loadStyles() {
    return request(API).then((b) => {
      data = { styles: b.styles || [], editModel: b.editModel || "" };
      drawList();
      if (panel.el) drawPost();
      return data;
    });
  }
  const styleById = (id) => (data ? data.styles.find((s) => s.id === id) : undefined);

  // ---- Editing Styles tab ----

  const section = { el: null, editingId: null, list: null };
  const q = (sel) => section.el.querySelector(sel);

  function renderSection(el) {
    if (!el) return;
    if (section.el !== el) mountSection(el);
    loadStyles().catch((err) => { q("[data-ps-list]").innerHTML = '<div class="ps-error">' + esc(err.message) + "</div>"; });
  }

  function mountSection(el) {
    section.el = el;
    el.innerHTML =
      '<div class="ps-head"><div><h3>Photo Styles</h3>' +
      '<p class="muted">Recipes for photo carousels in New Post → Photos. Each slide shows the photo, a WanGP edit of it, or a zoom into an earlier slide, with your overlays on top.</p></div>' +
      '<button type="button" data-ps-new aria-expanded="false" aria-controls="psForm">New Photo Style</button></div>' +
      '<form id="psForm" class="ps-form" hidden novalidate>' +
      "<h3 data-ps-form-title>New Photo Style</h3>" +
      '<label for="psName">Name</label><input type="text" id="psName" maxlength="60" autocomplete="off" placeholder="Bubble wrap">' +
      '<label for="psDesc">Description <span class="muted" style="font-weight:400">(optional)</span></label>' +
      '<textarea id="psDesc" data-tags="picker" maxlength="500" placeholder="What this style makes, shown on its card."></textarea>' +
      '<label for="psPrompt">Edit prompt</label>' +
      '<textarea id="psPrompt" data-tags="picker" maxlength="2000" placeholder="Wrap the main subject in bubble wrap"></textarea>' +
      '<div class="muted">What WanGP changes in the photo. Needed when a slide uses Edited image.</div>' +
      '<div class="ps-warn" data-ps-nomodel hidden>' + esc(NO_MODEL) + "</div>" +
      "<div data-ps-slides></div>" +
      '<div class="ps-error" data-ps-error></div>' +
      '<div class="ps-actions"><button type="submit" class="primary" data-ps-save>Save style</button><button type="button" data-ps-cancel>Cancel</button></div>' +
      "</form>" +
      '<div class="ps-list" data-ps-list><div class="muted">Loading…</div></div>';
    q("[data-ps-new]").addEventListener("click", () => openForm(null));
    q("[data-ps-cancel]").addEventListener("click", closeForm);
    q("#psForm").addEventListener("submit", (e) => { e.preventDefault(); void saveForm(); });
    q("[data-ps-list]").addEventListener("click", (e) => {
      const edit = e.target.closest("[data-ps-edit]");
      if (edit) return openForm(edit.dataset.psEdit);
      const del = e.target.closest("[data-ps-delete]");
      if (del) void deleteStyle(del.dataset.psDelete);
    });
  }

  function drawList() {
    if (!section.el || !data) return;
    q("[data-ps-list]").innerHTML = data.styles.map((s) => '<section class="ps-card">' +
      "<h4>" + esc(s.name) + "</h4>" +
      (s.description ? "<p>" + esc(s.description) + "</p>" : "") +
      '<div class="muted" style="margin-top:6px">' + s.slides.length + (s.slides.length === 1 ? " slide" : " slides") + ": " +
        esc(s.slides.map((sl) => sourceLabel(sl.source)).join(", ")) + "</div>" +
      '<div class="card-actions"><button type="button" data-ps-edit="' + esc(s.id) + '">Edit</button>' +
      '<button type="button" data-ps-delete="' + esc(s.id) + '">Delete</button></div></section>').join("") ||
      '<div class="muted">No Photo Styles yet.</div>';
  }

  function showNoModel(box, slides) {
    box.hidden = !(data && !data.editModel && usesEdit(slides));
  }

  function openForm(id) {
    const s = id ? styleById(id) : null;
    if (id && !s) return;
    section.editingId = id;
    q("[data-ps-form-title]").textContent = s ? "Edit " + s.name : "New Photo Style";
    q("#psName").value = s ? s.name : "";
    q("#psDesc").value = s ? s.description : "";
    q("#psPrompt").value = s ? s.prompt : "";
    q("[data-ps-error]").textContent = "";
    const first = data && data.editModel ? "edited" : "original";
    const slides = s ? s.slides.map(copySlide) : [{ source: { kind: first }, layers: [] }];
    const box = q("[data-ps-slides]");
    const fresh = box.cloneNode(false); // drop the last form's listeners
    box.replaceWith(fresh);
    section.list = slideList(fresh, {
      slides,
      images: () => null,
      editor: (i) => ({ title: "Slide " + (i + 1) + " overlays", background: null }),
      onChange: () => showNoModel(q("[data-ps-nomodel]"), section.list.slides),
    });
    showNoModel(q("[data-ps-nomodel]"), slides);
    q("#psForm").hidden = false;
    q("[data-ps-new]").setAttribute("aria-expanded", "true");
    q("#psName").focus();
  }

  function closeForm() {
    q("#psForm").hidden = true;
    q("[data-ps-new]").setAttribute("aria-expanded", "false");
    section.editingId = null;
    section.list = null;
  }

  async function saveForm() {
    const body = {
      name: q("#psName").value, description: q("#psDesc").value, prompt: q("#psPrompt").value,
      slides: payloadSlides(section.list.slides),
    };
    const btn = q("[data-ps-save]");
    btn.disabled = true;
    q("[data-ps-error]").textContent = "";
    try {
      if (section.editingId) {
        await request(API + "/" + encodeURIComponent(section.editingId), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      } else {
        await request(API, post(body));
      }
      closeForm();
      await loadStyles();
    } catch (err) {
      q("[data-ps-error]").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function deleteStyle(id) {
    const s = styleById(id);
    if (!s || !root.confirm("Delete the " + s.name + " Photo Style? Slides already made with it stay in Resources.")) return;
    try {
      await request(API + "/" + encodeURIComponent(id), { method: "DELETE" });
      if (section.editingId === id) closeForm();
      await loadStyles();
    } catch (err) {
      root.alert(err.message);
    }
  }

  // ---- New Post → Photos ----

  const panel = {
    el: null, ctx: null, on: false, setId: null, styleId: "", photoId: null, prompt: "", list: null,
    job: null, stamp: 0, gen: 0, timer: null, msg: "",
    /** counts changes to the slides and prompt; jobEdits is the count the current job was made from */
    edits: 0, jobEdits: 0,
    /** { jobId, ids, picked } once Use these added a job's slides */
    used: null,
    /** polls in a row that failed, for the back-off */
    errors: 0,
  };
  const p$ = (sel) => panel.el.querySelector(sel);

  /** The job's slides no longer match the panel: the slides or prompt changed after it was made. */
  const isStale = () => !!panel.job && panel.edits !== panel.jobEdits;

  /** A slide or the prompt changed: a job made before can't be used (its slides lack the change). */
  function markStale() {
    panel.edits++;
    if (panel.list) clearChangedPre(panel.list.slides);
    drawJob();
  }

  /** ctx: { setId: () => number, images: () => Resource[], pick: (ids) => Promise|void }. Safe to call often: the panel
   *  keeps its state and only redraws. */
  function renderPostPanel(el, ctx) {
    if (!el) return;
    panel.ctx = ctx;
    if (panel.el !== el) mountPost(el);
    const setId = ctx.setId();
    if (panel.setId !== setId) {
      panel.setId = setId;
      panel.photoId = null;
      dropJob();
    }
    drawPost();
    if (panel.on && panel.job && !SETTLED.includes(panel.job.state) && !panel.timer) poll();
  }

  function mountPost(el) {
    panel.el = el;
    el.innerHTML =
      '<label class="ps-toggle"><input type="checkbox" id="psUse"> Use a Photo Style</label>' +
      '<div class="ps-body" id="psBody" hidden>' +
      '<label for="psStyle">Photo Style</label><select id="psStyle"></select>' +
      '<div id="psNoStyles" class="muted" hidden>No Photo Styles yet. Make one on the Editing Styles tab.</div>' +
      '<div id="psStyleFields" hidden>' +
      '<label for="psPhoto">Photo</label><select id="psPhoto"></select>' +
      '<label for="psPostPrompt">Edit prompt <span class="muted" style="font-weight:400">(for this post only)</span></label>' +
      '<textarea id="psPostPrompt" data-tags="picker" maxlength="2000"></textarea>' +
      '<div class="ps-warn" data-ps-nomodel hidden>' + esc(NO_MODEL) + "</div>" +
      '<div id="psPostSlides"></div>' +
      '<div class="ps-actions"><button type="button" class="primary" id="psMake">Make slides</button>' +
      '<button type="button" id="psCancel" hidden>Cancel</button>' +
      '<button type="button" id="psSaveNew">Save as new style</button></div>' +
      '<div id="psState" role="status" style="margin-top:8px"></div>' +
      '<ul id="psNotes" class="ps-notes"></ul>' +
      '<div id="psPreviews" class="ps-previews"></div>' +
      '<div class="ps-warn" id="psStale" hidden>' + esc(STALE) + "</div>" +
      '<div class="ps-actions" id="psDone" hidden><button type="button" class="primary" id="psUseThese">Use these</button>' +
      '<button type="button" id="psAgain">Edit again</button></div>' +
      '<div id="psMsg" class="muted" style="margin-top:6px"></div>' +
      "</div></div>";
    panel.list = slideList(p$("#psPostSlides"), {
      slides: [],
      images: () => panel.ctx.images(),
      editor: (i) => ({
        title: "Slide " + (i + 1) + " overlays (this post only)",
        // the slide's image before its overlays, from the last made slides: the made slide already has them drawn
        background: panel.list.slides[i] && panel.list.slides[i].pre ? panel.list.slides[i].pre : null,
      }),
      onChange: () => { showNoModel(p$("[data-ps-nomodel]"), panel.list.slides); markStale(); },
    });
    p$("#psUse").addEventListener("change", (e) => {
      panel.on = e.target.checked;
      if (!panel.on) stopPolling();
      drawPost();
      if (panel.on) {
        loadStyles().catch((err) => { panel.msg = err.message; drawJob(); });
        if (panel.job && !SETTLED.includes(panel.job.state)) poll();
      }
    });
    p$("#psStyle").addEventListener("change", (e) => chooseStyle(e.target.value));
    p$("#psPhoto").addEventListener("change", (e) => { panel.photoId = Number(e.target.value) || null; dropJob(); drawPost(); });
    p$("#psPostPrompt").addEventListener("input", (e) => { panel.prompt = e.target.value; markStale(); });
    p$("#psMake").addEventListener("click", () => void make(false));
    p$("#psAgain").addEventListener("click", () => void make(true));
    p$("#psCancel").addEventListener("click", () => void cancelJob());
    p$("#psUseThese").addEventListener("click", () => void useThese());
    p$("#psSaveNew").addEventListener("click", () => void saveAsNew());
  }

  function chooseStyle(id) {
    const s = styleById(id);
    panel.styleId = s ? s.id : "";
    panel.prompt = s ? s.prompt : "";
    panel.list.slides = s ? s.slides.map(copySlide) : [];
    panel.msg = "";
    dropJob();
    drawPost();
  }

  /** Draws the panel from its state (the post form's reset can't lose it). */
  function drawPost() {
    if (!panel.el) return;
    p$("#psUse").checked = panel.on;
    p$("#psBody").hidden = !panel.on;
    if (!panel.on) return;
    const styles = data ? data.styles : [];
    if (panel.styleId && data && !styleById(panel.styleId)) { panel.styleId = ""; panel.list.slides = []; dropJob(); }
    p$("#psNoStyles").hidden = !data || styles.length > 0;
    p$("#psStyle").innerHTML = '<option value="">Choose a style</option>' +
      styles.map((s) => '<option value="' + esc(s.id) + '"' + (s.id === panel.styleId ? " selected" : "") + ">" + esc(s.name) + "</option>").join("");
    p$("#psStyleFields").hidden = !panel.styleId;
    const images = panel.ctx.images();
    if (!images.some((r) => r.id === panel.photoId)) {
      const next = images.length ? images[0].id : null;
      if (next !== panel.photoId && panel.photoId !== null) dropJob();
      panel.photoId = next;
    }
    p$("#psPhoto").innerHTML = images.length
      ? images.map((r) => '<option value="' + r.id + '"' + (r.id === panel.photoId ? " selected" : "") + ">@" + esc(r.tag) + " — " + esc(r.name) + "</option>").join("")
      : '<option value="">No images in this account set</option>';
    const promptEl = p$("#psPostPrompt");
    if (promptEl.value !== panel.prompt) promptEl.value = panel.prompt;
    panel.list.draw();
    showNoModel(p$("[data-ps-nomodel]"), panel.list.slides);
    drawJob();
  }

  function stateText(job) {
    switch (job.state) {
      case "waiting-gpu": return WAITING;
      case "editing": return "Editing the photo with WanGP… " + Math.round((job.progress || 0) * 100) + "%";
      case "drawing": return "Drawing the slides…";
      case "ready": return job.editReused
        ? "Ready. These use the edit WanGP made earlier for this photo and prompt; Edit again makes a new one."
        : "Ready.";
      case "failed": return "Couldn't make the slides: " + (job.error || "something went wrong.");
      case "cancelled": return "Cancelled. Nothing was kept.";
      default: return "";
    }
  }

  const previewUrl = (id, n, stamp) => API + "/jobs/" + encodeURIComponent(id) + "/slides/" + n + "?t=" + stamp;
  const preUrl = (id, n, stamp) => API + "/jobs/" + encodeURIComponent(id) + "/pre/" + n + "?t=" + stamp;

  function drawJob() {
    if (!panel.el) return;
    const job = panel.job;
    const busy = !!job && !SETTLED.includes(job.state);
    const ready = !!job && job.state === "ready";
    const stale = isStale();
    p$("#psMake").disabled = busy || !panel.photoId;
    p$("#psCancel").hidden = !busy;
    p$("#psState").textContent = job ? stateText(job) : "";
    p$("#psState").className = job && job.state === "failed" ? "ps-error" : "";
    p$("#psNotes").innerHTML = job ? job.notes.map((n) => "<li>" + esc(n) + "</li>").join("") : "";
    p$("#psPreviews").innerHTML = ready
      ? Array.from({ length: job.slides }, (_, n) => '<figure><img src="' + esc(previewUrl(job.id, n, panel.stamp)) + '" alt="Slide ' + (n + 1) + '">' +
        "<figcaption>Slide " + (n + 1) + "</figcaption></figure>").join("")
      : "";
    p$("#psDone").hidden = !ready;
    // Use these is done once per job; after a failed pick it stays, and trying again doesn't add the slides twice.
    // A stale job's slides lack the latest changes: only Make slides (which clears it) is offered.
    p$("#psUseThese").hidden = stale || !!(panel.used && panel.used.jobId === (job && job.id) && panel.used.picked);
    p$("#psAgain").hidden = stale || !(ready && usesEdit(panel.list.slides));
    p$("#psStale").hidden = !(ready && stale);
    p$("#psMsg").textContent = panel.msg;
  }

  function stopPolling() {
    if (panel.timer) clearTimeout(panel.timer);
    panel.timer = null;
  }

  /** Forgets the job (the style, photo or account set changed): its slides no longer match. One still running is
   *  cancelled, so it doesn't hold the graphics card ahead of campaign videos with no Cancel button left to stop it. */
  function dropJob() {
    stopPolling();
    panel.gen++;
    const job = panel.job;
    if (job && !SETTLED.includes(job.state)) {
      fetch(API + "/jobs/" + encodeURIComponent(job.id) + "/cancel", { method: "POST" }).catch(() => { /* it settles on its own */ });
    }
    panel.job = null;
    panel.used = null;
    panel.errors = 0;
    if (panel.list) for (const s of panel.list.slides) { delete s.pre; delete s.preKey; }
  }

  const stillOpen = () => panel.on && panel.el && panel.el.isConnected && panel.el.offsetParent !== null;

  /** Checks the job every second until it settles, the panel closes, or the style or photo changes. */
  function poll() {
    stopPolling();
    if (!panel.job) return;
    const gen = panel.gen, id = panel.job.id;
    // After an error, wait a little longer each time (up to 10 s) so a stopped server isn't asked every second.
    const wait = Math.min(10000, POLL_MS * Math.pow(2, panel.errors || 0));
    panel.timer = setTimeout(async () => {
      panel.timer = null;
      if (gen !== panel.gen || !stillOpen()) return;
      try {
        const view = await request(API + "/jobs/" + encodeURIComponent(id));
        if (gen !== panel.gen) return;
        if (panel.errors) { panel.errors = 0; panel.msg = ""; }
        setJob(view);
      } catch (err) {
        if (gen !== panel.gen) return;
        if (err.status === 404) {
          panel.job = null;
          panel.msg = "FreePoster lost track of these slides (it may have restarted). Make them again.";
          drawJob();
          return;
        }
        panel.errors = (panel.errors || 0) + 1;
        panel.msg = err.message === "Failed to fetch"
          ? "Couldn't reach FreePoster to check on the slides. Still trying…"
          : "Couldn't check on the slides: " + err.message + " Still trying…";
        drawJob();
      }
      if (panel.job && !SETTLED.includes(panel.job.state)) poll();
    }, wait);
  }

  function setJob(view) {
    const wasReady = panel.job && panel.job.id === view.id && panel.job.state === "ready";
    panel.job = view;
    if (view.state === "ready" && !wasReady && !isStale()) {
      panel.stamp = Date.now();
      panel.list.slides.forEach((s, i) => {
        if (i < view.slides) { s.pre = preUrl(view.id, i, panel.stamp); s.preKey = JSON.stringify(s.source); }
      });
    }
    drawJob();
  }

  async function make(again) {
    const style = styleById(panel.styleId);
    if (!style) return;
    if (!panel.photoId) { panel.msg = "Choose a photo first."; return drawJob(); }
    stopPolling();
    panel.gen++;
    const gen = panel.gen;
    panel.msg = "";
    p$("#psMake").disabled = true;
    // the panel as sent: a change made while the request is on its way leaves the new job stale
    const edits = panel.edits;
    try {
      const view = await request("/api/photo-styles/make", post({
        setId: panel.setId, photoResourceId: panel.photoId, styleName: style.name, prompt: panel.prompt,
        slides: payloadSlides(panel.list.slides), editAgain: !!again,
      }));
      if (gen !== panel.gen) return;
      panel.used = null;
      panel.errors = 0;
      panel.jobEdits = edits;
      setJob(view);
      if (!SETTLED.includes(view.state)) poll();
    } catch (err) {
      if (gen !== panel.gen) return;
      panel.msg = err.message;
      drawJob();
    }
  }

  async function cancelJob() {
    if (!panel.job) return;
    p$("#psCancel").disabled = true;
    try {
      await request(API + "/jobs/" + encodeURIComponent(panel.job.id) + "/cancel", { method: "POST" });
    } catch (err) {
      panel.msg = err.message;
      drawJob();
    } finally {
      p$("#psCancel").disabled = false;
    }
  }

  async function useThese() {
    const job = panel.job;
    if (!job || job.state !== "ready" || isStale()) return;
    const btn = p$("#psUseThese");
    btn.disabled = true;
    try {
      let used = panel.used && panel.used.jobId === job.id ? panel.used : null;
      if (!used) {
        const out = await request(API + "/jobs/" + encodeURIComponent(job.id) + "/use", { method: "POST" });
        used = panel.used = { jobId: job.id, ids: out.resourceIds, picked: false };
      }
      await panel.ctx.pick(used.ids);
      used.picked = true;
      panel.msg = "Added " + used.ids.length + (used.ids.length === 1 ? " slide" : " slides") +
        " to this account set's images and picked them for this post.";
    } catch (err) {
      panel.msg = err.message;
    } finally {
      btn.disabled = false;
      drawJob();
    }
  }

  async function saveAsNew() {
    const style = styleById(panel.styleId);
    if (!style) return;
    const name = root.prompt("Name for the new Photo Style", style.name + " copy");
    if (!name || !name.trim()) return;
    const out = styleSlides(panel.list.slides);
    try {
      const saved = await request(API, post({ name, description: style.description, prompt: panel.prompt, slides: out.slides }));
      data.styles.push(saved);
      panel.styleId = saved.id; // this post's slides (specific images included) stay as they are
      panel.msg = (out.changed ? SAVED_AS_ORIGINAL + " " : "") + "Saved as " + saved.name + ".";
      drawList();
      drawPost();
    } catch (err) {
      panel.msg = err.message;
      drawJob();
    }
  }

  root.PhotoStyles = {
    renderSection,
    renderPostPanel,
    helpers: { sourceOptions, moveSlide, removeSlide, styleSlides, payloadSlides, clearChangedPre },
  };
})(window);
