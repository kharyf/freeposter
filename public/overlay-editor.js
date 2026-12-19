// The overlay editor: text, emoji and transparent-image layers placed on a 9:16 stage and saved to a custom Editing
// Style (PUT /api/styles/:id/layers). Opened from the Editing Styles tab. A classic script, like overlay-library.js,
// exposing window.openOverlayEditor(style, onSaved). The layer model, its limits and defaults are in
// src/edit/overlays/layers.ts; the stage only approximates the drawing, and Exact preview asks the server for the real frame.
(function (root) {
  var W = 1080;
  var H = 1920;
  var MAX_LAYERS = 20;
  var MAX_TEXT = 200;
  var NO_ALPHA = "This image has no transparent areas; it will cover the video behind it.";
  var ANCHORS = [["top-left", "Top left"], ["top", "Top"], ["top-right", "Top right"], ["left", "Left"], ["center", "Centre"],
    ["right", "Right"], ["bottom-left", "Bottom left"], ["bottom", "Bottom"], ["bottom-right", "Bottom right"]];
  var TEXT_DEFAULTS = { font: "Montserrat", size: 96, color: "#FFFFFF", outlineColor: "#000000", outline: 6, shadow: 0, box: null, bold: true, italic: false };
  var ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  var PLACEHOLDER = /\{([a-z0-9_]{1,32})\}/g;
  /**
   * libass scales a font so its ascent plus descent (OS/2 usWinAscent + usWinDescent, else hhea's) is the layer's size,
   * while CSS sizes the em; so on the stage a text's CSS size is its size times emPerSize, read from the font file.
   */
  var emPerSize = {};
  var FALLBACK_EM = 0.8;
  function winScale(buf) {
    try {
      var v = new DataView(buf);
      var t = {};
      for (var i = 0; i < v.getUint16(4); i++) {
        var o = 12 + i * 16;
        t[String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3))] = v.getUint32(o + 8);
      }
      var sum = t["OS/2"] ? v.getInt16(t["OS/2"] + 74) + v.getInt16(t["OS/2"] + 76) : 0; // signed, as libass reads them
      if (!sum && t.hhea) sum = v.getInt16(t.hhea + 4) - v.getInt16(t.hhea + 6);
      return sum > 0 ? v.getUint16(t.head + 18) / sum : null;
    } catch (e) { return null; }
  }

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ESCAPES[c]; }); }

  // ---- A copy of the placement maths in src/edit/overlays/layers.ts (placeBox, anchorPoint) and SAFE_AREA in
  // ---- src/edit/captions.ts. Keep them in step: the stage must put a layer where the render will.
  var SAFE_AREA = { top: 0.10, bottom: 0.20, right: 0.15, left: 0.06 };
  var SAFE = { left: Math.ceil(W * SAFE_AREA.left), right: W - Math.ceil(W * SAFE_AREA.right), top: Math.ceil(H * SAFE_AREA.top), bottom: H - Math.ceil(H * SAFE_AREA.bottom) };
  function col(a) { return /left$/.test(a) ? 0 : /right$/.test(a) ? 1 : 0.5; }
  function row(a) { return /^top/.test(a) ? 0 : /^bottom/.test(a) ? 1 : 0.5; }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function placeBox(l, w, h) {
    var fit = function (v, size, lo, hi) { return size > hi - lo ? Math.round((lo + hi) / 2 - size / 2) : clamp(v, lo, hi - size); };
    var x = Math.round(col(l.anchor) * W + l.x - col(l.anchor) * w);
    var y = Math.round(row(l.anchor) * H + l.y - row(l.anchor) * h);
    return l.safe ? { x: fit(x, w, SAFE.left, SAFE.right), y: fit(y, h, SAFE.top, SAFE.bottom) } : { x: x, y: y };
  }
  function anchorPoint(l) {
    var x = Math.round(col(l.anchor) * W + l.x);
    var y = Math.round(row(l.anchor) * H + l.y);
    return l.safe ? { x: clamp(x, SAFE.left, SAFE.right), y: clamp(y, SAFE.top, SAFE.bottom) } : { x: x, y: y };
  }
  /** A text layer saved without `align` gets the anchor's side (layers.ts parseLayer). */
  function sideAlign(anchor) { return col(anchor) === 0 ? "left" : col(anchor) === 1 ? "right" : "center"; }
  /** Pictures are scaled to even sizes, at least 2 px (render.ts). */
  function even(v) { return Math.max(2, Math.floor(v / 2) * 2); }

  // ---- The checks layers.ts makes, so a mistake shows while typing rather than on Save.
  function graphemes(s) {
    if (!root.Intl || !Intl.Segmenter) return Array.from(s);
    return Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(s), function (g) { return g.segment; });
  }
  function isSingleEmoji(s) {
    var g = graphemes(String(s || "").trim());
    return g.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(g[0]);
  }
  /** Emoji as layers.ts finds them in text: ©, ® and ™ are pictographic to Unicode but ordinary in a font, so they're allowed. */
  var EMOJI_IN_TEXT = /(?![\u00A9\u00AE\u2122])\p{Extended_Pictographic}/u;
  function textProblem(text) {
    if (!String(text).trim()) return "is empty";
    if (text.length > MAX_TEXT) return "is too long (at most " + MAX_TEXT + " characters)";
    if (EMOJI_IN_TEXT.test(text)) return "contains an emoji: put emoji in an emoji layer";
    return null;
  }
  var RANGES = { start: [0, 86400], end: [0, 86400], x: [-1920, 1920], y: [-1920, 1920], opacity: [0, 1], fadeSec: [0, 2], outline: [0, 20], shadow: [0, 20], width: [8, 1080] };
  var LABELS = { start: "Start", end: "End", x: "X", y: "Y", opacity: "Opacity", fadeSec: "Fade", outline: "Outline", shadow: "Shadow", width: "Width", size: "Size" };
  function layerProblem(l) {
    var ranges = Object.assign({}, RANGES, { size: l.type === "emoji" ? [16, 600] : [16, 300] });
    for (var k in ranges) {
      if (!(k in l) || ((k === "end" || k === "width") && l[k] === null)) continue;
      var v = l[k];
      if (typeof v !== "number" || !isFinite(v) || v < ranges[k][0] || v > ranges[k][1]) return LABELS[k] + " must be a number from " + ranges[k][0] + " to " + ranges[k][1] + ".";
    }
    if (l.end !== null && l.end <= l.start) return "End must be after start.";
    if (l.type === "text") { var p = textProblem(l.text); if (p) return "Text " + p + "."; }
    if (l.type === "emoji" && !isSingleEmoji(l.emoji)) return "Emoji must be a single emoji.";
    if (l.type === "image" && !/^[0-9a-f]{64}$/i.test(l.asset)) return "Choose an image.";
    return null;
  }

  /** A whole layer from a partial one (a preset, a new layer), with the server's defaults. Only model keys are kept. */
  function withDefaults(r) {
    var d = function (v, def) { return v === undefined ? def : v; };
    var anchor = d(r.anchor, "center");
    var l = { type: r.type, start: d(r.start, 0), end: d(r.end, null), anchor: anchor, x: d(r.x, 0), y: d(r.y, 0), opacity: d(r.opacity, 1), fadeSec: d(r.fadeSec, 0), safe: d(r.safe, true) };
    if (r.type === "text") {
      l.text = d(r.text, "");
      for (var k in TEXT_DEFAULTS) l[k] = d(r[k], TEXT_DEFAULTS[k]);
      l.align = d(r.align, sideAlign(anchor));
    } else if (r.type === "emoji") {
      l.emoji = d(r.emoji, ""); l.size = d(r.size, 160);
    } else {
      l.asset = d(r.asset, ""); l.width = d(r.width, null); l.fit = d(r.fit, "free");
    }
    return { l: l, alignSet: r.type === "text" && r.align !== undefined && r.align !== sideAlign(anchor) };
  }

  function request(url, opts) {
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw new Error(body.error || "Request failed (" + res.status + ").");
        return body;
      });
    });
  }

  /**
   * Each font is fetched and registered once per page (FontFace, the script form of @font-face), and only when a layer
   * uses it. faces[family]: "loading", "loaded" or "failed"; a failure is tried again the next time the editor opens.
   */
  var faces = {};
  var onFontReady = []; // the open editors' redraws, run when a font arrives or fails
  function useFont(f) {
    if (faces[f.family] || !root.FontFace) return;
    faces[f.family] = "loading";
    fetch(f.url).then(function (res) { if (!res.ok) throw new Error(); return res.arrayBuffer(); }).then(function (buf) {
      emPerSize[f.family] = winScale(buf) || FALLBACK_EM;
      var face = new FontFace(f.family, buf);
      document.fonts.add(face);
      return face.load();
    }).then(function () { faces[f.family] = "loaded"; }, function () { faces[f.family] = "failed"; })
      .then(function () { onFontReady.forEach(function (fn) { fn(); }); });
  }

  var SHELL =
    '<div class="oe-head"><h2 id="oeTitle"></h2><button type="button" data-oe-close aria-label="Close">Close</button></div>' +
    '<div class="oe-body">' +
    '<div class="oe-col">' +
    '<div class="oe-stage" data-oe-stage><div class="oe-frame" data-oe-frame></div></div>' +
    '<label class="oe-inline">Safe zone (all apps) <select data-oe-guide aria-label="Safe zone guide">' +
    '<option value="all">All</option><option value="tiktok">TikTok</option><option value="instagram">Instagram</option>' +
    '<option value="youtube">YouTube</option><option value="none">Hide</option></select></label>' +
    '<p class="muted oe-note">Drag a layer to move it. The stage is a close guide; Exact preview draws the real frame.</p></div>' +
    '<div class="oe-col oe-preview" data-oe-preview hidden><div class="oe-preview-img"><img data-oe-preview-img alt="Exact preview frame"></div>' +
    '<ul class="oe-notes" data-oe-notes></ul></div>' +
    '<div class="oe-col oe-side">' +
    '<h3>Layers <span class="muted" data-oe-count></span></h3>' +
    '<div class="oe-adds"><button type="button" data-oe-add="text">Add text</button><button type="button" data-oe-add="image">Add image</button></div>' +
    '<div class="oe-adds"><input type="text" data-oe-emoji-in placeholder="One emoji, like 🔥" aria-label="Emoji to add" maxlength="32">' +
    '<button type="button" data-oe-add="emoji">Add emoji</button></div>' +
    '<div class="oe-adds"><select data-oe-preset aria-label="Preset"></select><button type="button" data-oe-add="preset">Add preset</button></div>' +
    '<div class="ol-error" data-oe-add-error role="alert" hidden></div>' +
    '<p class="muted oe-note">Top layer first: higher layers draw over lower ones.</p>' +
    '<ol class="oe-list" data-oe-list></ol>' +
    '<div class="oe-props" data-oe-props></div>' +
    '<h3 data-oe-exact>Exact preview</h3>' +
    '<div class="oe-adds" data-oe-exact><label class="oe-inline">At second <input type="number" min="0" step="0.1" value="0" data-oe-t></label>' +
    '<button type="button" data-oe-preview-btn>Exact preview</button></div>' +
    '<div data-oe-ptext></div>' +
    '<div class="ol-error" data-oe-preview-error role="alert" hidden></div>' +
    '</div></div>' +
    '<div class="ol-error" data-oe-save-error role="alert" hidden></div>' +
    '<div class="cp-buttons row oe-foot"><span class="muted" data-oe-status role="status"></span>' +
    '<button type="button" data-oe-close>Close</button><button type="button" class="go" data-oe-save>Save</button></div>';

  /** Opens the editor for a custom style. `onSaved` runs after each successful save, so the caller can reload its list. */
  function openOverlayEditor(style, onSaved, opts) {
    var photo = !!opts && opts.mode === "photo"; // one carousel slide: no timing, no exact preview, saved through opts.save
    // On a photo slide there is no timing: every layer is on for the whole slide, whatever it arrived with.
    function slideLayer(r) { var it = withDefaults(r); if (photo) { it.l.start = 0; it.l.end = null; it.l.fadeSec = 0; } return it; }
    var dlg = document.createElement("dialog");
    dlg.className = "cp-dialog oe-dialog";
    dlg.setAttribute("aria-labelledby", "oeTitle");
    dlg.innerHTML = SHELL;
    dlg.querySelector("#oeTitle").textContent = photo && opts.title ? opts.title : "Overlays: " + style.name;
    if (photo) {
      dlg.querySelectorAll("[data-oe-exact]").forEach(function (el) { el.hidden = true; el.style.display = "none"; }); // .oe-adds is display:flex, which beats [hidden]
      if (opts.background) {
        var bg = dlg.querySelector("[data-oe-frame]").style;
        bg.backgroundImage = "url(" + JSON.stringify(opts.background) + ")";
        bg.backgroundSize = "cover";
        bg.backgroundPosition = "center";
      }
    }
    var $ = function (sel) { return dlg.querySelector(sel); };
    var stageEl = $("[data-oe-stage]");
    var frameEl = $("[data-oe-frame]");
    var listEl = $("[data-oe-list]");
    var propsEl = $("[data-oe-props]");
    var opener = document.activeElement;

    var items = (style.layers || []).map(slideLayer);
    var sel = items.length ? items.length - 1 : -1;
    var dirty = false;
    var assets = {}; // sha256 -> library asset (name, width, height, hasAlpha)
    var dims = {}; // sha256 -> natural size, for images the library no longer lists
    var broken = {}; // sha256 -> true when the image couldn't be loaded
    var fonts = [];
    var fontsListed = false;
    var presets = [];
    var ptext = {}; // placeholder name -> preview text
    var ptextNames = "";
    var previewUrl = null;
    var scale = 0.25;

    function showError(sel, text) { var el = $(sel); el.textContent = text || ""; el.hidden = !text; }
    function setStatus(text) { $("[data-oe-status]").textContent = text || ""; }
    function changed() { dirty = true; setStatus(""); showError("[data-oe-save-error]", ""); }
    function fill(text) { return text.replace(PLACEHOLDER, function (m, n) { return ptext[n] && ptext[n].trim() ? ptext[n] : m; }); }

    // ---- The stage: a 1080x1920 frame scaled to fit, so every layer is placed in the render's own pixels.
    function imageSize(l) {
      if (l.fit === "frame") return { w: W, h: H };
      var a = assets[l.asset] || dims[l.asset];
      if (!a) {
        if (!(l.asset in dims) && l.asset) {
          dims[l.asset] = null;
          var probe = new Image();
          probe.onload = function () { dims[l.asset] = { width: probe.naturalWidth, height: probe.naturalHeight }; drawStage(); };
          probe.onerror = function () { broken[l.asset] = true; renderList(); renderProps(); };
          probe.src = "/api/overlays/assets/" + encodeURIComponent(l.asset);
        }
        return null;
      }
      var wide = l.width === null ? Math.min(a.width, W) : l.width;
      var tall = (wide * a.height) / a.width;
      if (tall > 2 * H) { wide = (wide * 2 * H) / tall; tall = 2 * H; }
      return { w: even(wide), h: even(tall) };
    }

    function place(el, item) {
      var l = item.l;
      el.style.opacity = isFinite(l.opacity) ? clamp(l.opacity, 0, 1) : 1;
      if (l.type === "text") {
        var p = anchorPoint(l);
        var cx = { left: 0, center: 50, right: 100 }[l.align];
        el.style.left = p.x + "px";
        el.style.top = p.y + "px";
        // A box's padding reaches past the text in libass, so the text, not the box, sits on the point.
        var pad = l.box && isFinite(l.outline) ? l.outline : 0;
        el.style.transform = "translate(calc(" + -cx + "% + " + pad * (cx / 50 - 1) + "px), calc(" + -row(l.anchor) * 100 + "% + " + pad * (row(l.anchor) * 2 - 1) + "px))";
        return;
      }
      var size = l.type === "emoji" ? { w: even(l.size), h: even(l.size) } : imageSize(l);
      if (!size) { el.style.display = "none"; return; }
      el.style.display = "";
      var box = l.type === "image" && l.fit === "frame" ? { x: 0, y: 0 } : placeBox(l, size.w, size.h);
      el.style.left = box.x + "px";
      el.style.top = box.y + "px";
      el.style.width = size.w + "px";
      el.style.height = size.h + "px";
      if (l.type === "emoji") { el.style.fontSize = Math.round(size.h * 0.82) + "px"; el.style.lineHeight = size.h + "px"; }
    }

    function drawLayer(item, i) {
      var l = item.l;
      var el = document.createElement("div");
      el.className = "oe-layer oe-" + l.type + (i === sel ? " sel" : "");
      el.dataset.i = i;
      el.tabIndex = 0;
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", "Layer: " + summary(l) + ". Arrow keys move it.");
      if (l.type === "text") {
        var s = el.style;
        el.textContent = fill(l.text);
        var font = fonts.filter(function (f) { return f.family === l.font; })[0];
        if (font) useFont(font);
        s.fontFamily = JSON.stringify(l.font) + ", sans-serif";
        s.fontSize = (l.size * (emPerSize[l.font] || FALLBACK_EM)) + "px";
        s.lineHeight = l.size + "px";
        s.color = l.color;
        s.fontWeight = l.bold ? "bold" : "normal";
        s.fontStyle = l.italic ? "italic" : "normal";
        s.textAlign = l.align;
        s.maxWidth = (l.safe ? SAFE.right - SAFE.left : W) + "px";
        if (l.box) {
          // ASS BorderStyle 3: a box in the box colour, the outline width as its padding, no outline on the letters.
          s.background = l.box;
          s.padding = l.outline + "px";
          if (l.shadow) s.boxShadow = l.shadow + "px " + l.shadow + "px 0 " + l.box;
        } else {
          if (l.outline) s.webkitTextStroke = (l.outline * 2) + "px " + l.outlineColor;
          if (l.shadow) s.textShadow = l.shadow + "px " + l.shadow + "px 0 rgba(0,0,0,.6)";
        }
      } else if (l.type === "emoji") {
        el.textContent = l.emoji;
      } else {
        var img = document.createElement("img");
        img.alt = "";
        img.draggable = false;
        if (l.asset) {
          img.onerror = function () { img.style.visibility = "hidden"; if (!broken[l.asset]) { broken[l.asset] = true; renderList(); renderProps(); } };
          img.src = "/api/overlays/assets/" + encodeURIComponent(l.asset);
        }
        el.appendChild(img);
      }
      place(el, item);
      return el;
    }

    function drawStage() {
      frameEl.textContent = "";
      items.forEach(function (item, i) { frameEl.appendChild(drawLayer(item, i)); });
      var guide = document.createElement("div");
      guide.className = "oe-safe";
      guide.hidden = $("[data-oe-guide]").value === "none";
      guide.style.cssText = "left:" + SAFE.left + "px;top:" + SAFE.top + "px;width:" + (SAFE.right - SAFE.left) + "px;height:" + (SAFE.bottom - SAFE.top) + "px";
      frameEl.appendChild(guide);
    }

    function fitStage() {
      scale = stageEl.clientWidth / W || 0.25;
      frameEl.style.transform = "scale(" + scale + ")";
    }

    // ---- Moving a layer: the offset from its anchor follows the pointer. A safe layer is held inside the safe area
    // ---- the way placeBox/anchorPoint hold it, and the offset saved is the held one, so it never drifts out of sight.
    function moveTo(item, x, y) {
      var l = item.l;
      x = clamp(Math.round(x), -1920, 1920);
      y = clamp(Math.round(y), -1920, 1920);
      if (l.safe) {
        var trial = Object.assign({}, l, { x: x, y: y });
        if (l.type === "text") {
          var p = anchorPoint(trial);
          x = p.x - col(l.anchor) * W; y = p.y - row(l.anchor) * H;
        } else {
          var size = l.type === "emoji" ? { w: even(l.size), h: even(l.size) } : imageSize(l);
          if (size) {
            var b = placeBox(trial, size.w, size.h);
            x = b.x - col(l.anchor) * W + col(l.anchor) * size.w;
            y = b.y - row(l.anchor) * H + row(l.anchor) * size.h;
          }
        }
      }
      l.x = Math.round(x); l.y = Math.round(y);
      var el = frameEl.querySelector('[data-i="' + items.indexOf(item) + '"]');
      if (el) place(el, item);
      fillFields(["x", "y"]);
      changed();
    }

    var drag = null;
    frameEl.addEventListener("pointerdown", function (e) {
      var el = e.target.closest(".oe-layer");
      if (!el) { select(-1); return; }
      var i = Number(el.dataset.i);
      if (i !== sel) select(i);
      var item = items[i];
      if (item.l.type === "image" && item.l.fit === "frame") return;
      e.preventDefault();
      frameEl.querySelector('[data-i="' + i + '"]').focus({ preventScroll: true });
      drag = { item: item, sx: e.clientX, sy: e.clientY, x: item.l.x, y: item.l.y, id: e.pointerId };
      frameEl.setPointerCapture(e.pointerId);
    });
    frameEl.addEventListener("pointermove", function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      moveTo(drag.item, drag.x + (e.clientX - drag.sx) / scale, drag.y + (e.clientY - drag.sy) / scale);
    });
    var endDrag = function (e) { if (drag && e.pointerId === drag.id) { drag = null; renderList(); } };
    frameEl.addEventListener("pointerup", endDrag);
    frameEl.addEventListener("pointercancel", endDrag);
    frameEl.addEventListener("keydown", function (e) {
      var el = e.target.closest(".oe-layer");
      if (!el) return;
      var item = items[Number(el.dataset.i)];
      var step = e.shiftKey ? 50 : 10;
      var d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (d && !(item.l.type === "image" && item.l.fit === "frame")) {
        e.preventDefault();
        moveTo(item, item.l.x + d[0], item.l.y + d[1]);
        frameEl.querySelector('[data-i="' + el.dataset.i + '"]').focus({ preventScroll: true });
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        select(Number(el.dataset.i));
      }
    });

    // ---- The layer list, top layer first.
    function summary(l) {
      if (l.type === "text") return "Text “" + (l.text.length > 28 ? l.text.slice(0, 27) + "…" : l.text) + "”";
      if (l.type === "emoji") return "Emoji " + l.emoji;
      var a = assets[l.asset];
      return "Image " + (a ? a.name : l.asset ? l.asset.slice(0, 8) : "(none)") + (l.fit === "frame" ? " (whole frame)" : "");
    }

    /** Why the stage can't show this layer as it will be drawn, or null. */
    function stageNote(l) {
      if (l.type === "text" && fontsListed && !fonts.some(function (f) { return f.family === l.font; })) return "Font " + l.font + " isn't installed; the edit and the stage use a fallback font.";
      if (l.type === "text" && faces[l.font] === "failed") return "Font " + l.font + " couldn't be loaded; the stage shows a fallback font.";
      if (l.type === "image" && broken[l.asset]) return "This image couldn't be loaded, so the stage can't show it.";
      return null;
    }

    function renderList() {
      $("[data-oe-count]").textContent = items.length + " of " + MAX_LAYERS;
      dlg.querySelectorAll("[data-oe-add]").forEach(function (b) { b.disabled = items.length >= MAX_LAYERS; });
      listEl.innerHTML = items.map(function (item, i) { return i; }).reverse().map(function (i) {
        var l = items[i].l;
        var bad = layerProblem(l);
        return '<li class="oe-row' + (i === sel ? " sel" : "") + '">' +
          '<button type="button" class="oe-row-main" data-oe-pick="' + i + '"' + (i === sel ? ' aria-current="true"' : "") + ">" +
          (bad ? '<span class="oe-bad" title="' + esc(bad) + '">!</span> ' : "") + esc(summary(l)) +
          (stageNote(l) ? ' <span class="oe-warn" title="' + esc(stageNote(l)) + '">(not shown right)</span>' : "") + "</button>" +
          '<button type="button" data-oe-up="' + i + '" aria-label="Move up"' + (i === items.length - 1 ? " disabled" : "") + ">↑</button>" +
          '<button type="button" data-oe-down="' + i + '" aria-label="Move down"' + (i === 0 ? " disabled" : "") + ">↓</button>" +
          '<button type="button" data-oe-del="' + i + '" aria-label="Delete layer">✕</button></li>';
      }).join("") || '<li class="muted">No layers yet.</li>';
    }

    listEl.addEventListener("click", function (e) {
      var b = e.target.closest("button");
      if (!b) return;
      var d = b.dataset;
      if (d.oePick !== undefined) { select(Number(d.oePick)); return; }
      var i = Number(d.oeUp !== undefined ? d.oeUp : d.oeDown !== undefined ? d.oeDown : d.oeDel);
      if (d.oeDel !== undefined) {
        items.splice(i, 1);
        sel = sel === i ? Math.min(i, items.length - 1) : sel > i ? sel - 1 : sel;
      } else {
        var j = d.oeUp !== undefined ? i + 1 : i - 1;
        var t = items[i]; items[i] = items[j]; items[j] = t;
        if (sel === i) sel = j; else if (sel === j) sel = i;
      }
      changed();
      redraw();
      var again = d.oeDel !== undefined ? null : listEl.querySelector('[data-oe-' + (d.oeUp !== undefined ? "up" : "down") + '="' + (d.oeUp !== undefined ? i + 1 : i - 1) + '"]');
      (again && !again.disabled ? again : listEl.querySelector(".oe-row-main") || $("[data-oe-add]")).focus();
    });

    function select(i) { sel = i; redraw(); }
    function redraw() { drawStage(); renderList(); renderProps(); renderPlaceholders(); }

    // ---- The properties panel. Fields are built for the layer's type, then filled from the layer (never through HTML).
    var num = function (label, key, min, max, step, ph) {
      return '<label>' + label + ' <input type="number" data-oe-f="' + key + '" min="' + min + '" max="' + max + '" step="' + step + '"' + (ph ? ' placeholder="' + ph + '"' : "") + "></label>";
    };
    var check = function (label, key) { return '<label class="oe-check"><input type="checkbox" data-oe-f="' + key + '"> ' + label + "</label>"; };
    var colour = function (label, key) { return '<label>' + label + ' <input type="color" data-oe-f="' + key + '"></label>'; };
    var choose = function (label, key, opts) {
      return '<label>' + label + ' <select data-oe-f="' + key + '">' + opts.map(function (o) { return '<option value="' + esc(o[0]) + '">' + esc(o[1]) + "</option>"; }).join("") + "</select></label>";
    };

    function renderProps() {
      var item = items[sel];
      if (!item) { propsEl.innerHTML = '<p class="muted">Add a layer, or pick one on the stage or in the list.</p>'; return; }
      var l = item.l;
      var html = "<h3>" + esc(l.type === "text" ? "Text" : l.type === "emoji" ? "Emoji" : "Image") + " layer</h3><div class=\"oe-grid\">";
      if (l.type === "text") {
        html += '<label class="oe-wide">Text <textarea data-oe-f="text" data-tags="picker" maxlength="' + MAX_TEXT + '" rows="2"></textarea></label>' +
          '<p class="muted oe-wide oe-note">Placeholders like {hook} are filled only when an agent supplies overlay text for the post; otherwise the layer is left out of the video.</p>' +
          '<label class="oe-wide">Font <span class="oe-adds"><select data-oe-f="font"></select><button type="button" data-oe-font-add>Add font…</button>' +
          '<input type="file" accept=".ttf,.otf" hidden data-oe-font-file aria-label="Font file"></span></label>' +
          num("Size", "size", 16, 300, 1) +
          choose("Text sits", "align", [["left", "Its left edge on the point"], ["center", "Centred on the point"], ["right", "Its right edge on the point"]]) +
          colour("Colour", "color") + colour("Outline colour", "outlineColor") +
          num("Outline", "outline", 0, 20, 1) + num("Shadow", "shadow", 0, 20, 1) +
          check("Bold", "bold") + check("Italic", "italic") +
          check("Background box", "boxOn") + colour("Box colour", "boxColor") + num("Box opacity %", "boxAlpha", 0, 100, 5);
      } else if (l.type === "emoji") {
        html += '<label>Emoji <input type="text" data-oe-f="emoji" maxlength="32"></label>' + num("Size", "size", 16, 600, 1);
      } else {
        html += '<div class="oe-wide oe-adds"><span class="oe-thumb">' + (l.asset ? '<img alt="" src="/api/overlays/assets/' + esc(encodeURIComponent(l.asset)) + '">' : "") +
          '</span><button type="button" data-oe-change-image>Change image…</button></div>' +
          (assets[l.asset] && assets[l.asset].hasAlpha === false ? '<p class="note oe-wide" role="status">' + esc(NO_ALPHA) + "</p>" : "") +
          num("Width (px)", "width", 8, 1080, 1, "its own size") + check("Cover the whole frame", "fitFrame");
      }
      var frame = l.type === "image" && l.fit === "frame";
      html += choose("Anchor", "anchor", ANCHORS) + num("X offset", "x", -1920, 1920, 1) + num("Y offset", "y", -1920, 1920, 1) +
        (photo ? "" : num("Start (s)", "start", 0, 86400, 0.1)) + (photo ? "" : num("End (s)", "end", 0, 86400, 0.1, "end of video")) +
        (photo ? "" : num("Fade (s)", "fadeSec", 0, 2, 0.1)) + num("Opacity", "opacity", 0, 1, 0.05) +
        check("Keep inside the safe zone", "safe") + "</div>" +
        (photo ? "" : '<p class="muted oe-note">An empty end means the end of the video. A fade is at most half the layer\'s time on screen.</p>') +
        '<div class="ol-error" data-oe-problem role="alert" hidden></div><div class="ol-error" data-oe-font-error role="alert" hidden></div>';
      if (stageNote(l)) html = '<p class="note" role="status">' + esc(stageNote(l)) + "</p>" + html;
      propsEl.innerHTML = html;
      if (l.type === "text") fontOptions(l.font);
      if (frame) ["width", "anchor", "x", "y", "safe"].forEach(function (k) { var f = propsEl.querySelector('[data-oe-f="' + k + '"]'); if (f) f.disabled = true; });
      fillFields();
      showError("[data-oe-problem]", layerProblem(l));
    }

    function fontOptions(current) {
      var s = propsEl.querySelector('[data-oe-f="font"]');
      if (!s) return;
      var list = fonts.map(function (f) { return f.family; }).filter(function (fam, i, all) { return all.indexOf(fam) === i; });
      if (list.indexOf(current) < 0) list.unshift(current);
      s.innerHTML = list.map(function (fam) {
        var f = fonts.filter(function (x) { return x.family === fam; })[0];
        return '<option value="' + esc(fam) + '">' + esc(fam + (!f ? " (not installed)" : f.builtIn ? "" : " (yours)")) + "</option>";
      }).join("");
      s.value = current;
    }

    function boxParts(box) { return { on: !!box, color: box ? box.slice(0, 7) : "#000000", alpha: box && box.length === 9 ? Math.round(parseInt(box.slice(7), 16) / 2.55) : box ? 100 : 70 }; }

    function fillFields(only) {
      var l = items[sel] && items[sel].l;
      if (!l) return;
      propsEl.querySelectorAll("[data-oe-f]").forEach(function (f) {
        var k = f.dataset.oeF;
        if (only && only.indexOf(k) < 0) return;
        if (k === "boxOn" || k === "boxColor" || k === "boxAlpha") {
          var b = boxParts(l.box);
          if (k === "boxOn") f.checked = b.on; else f.value = k === "boxColor" ? b.color.toLowerCase() : b.alpha;
          if (k !== "boxOn") f.disabled = !b.on;
        } else if (k === "fitFrame") f.checked = l.fit === "frame";
        else if (f.type === "checkbox") f.checked = !!l[k];
        else if (f.type === "color") f.value = String(l[k]).toLowerCase();
        else f.value = l[k] === null || (typeof l[k] === "number" && !isFinite(l[k])) ? "" : l[k];
      });
    }

    var NUMBERS = ["start", "x", "y", "opacity", "fadeSec", "size", "outline", "shadow"];
    function onField(e) {
      var f = e.target.closest("[data-oe-f]");
      if (!f || !items[sel]) return;
      var item = items[sel];
      var l = item.l;
      var k = f.dataset.oeF;
      var v = f.value;
      if (k === "boxOn" || k === "boxColor" || k === "boxAlpha") {
        var on = propsEl.querySelector('[data-oe-f="boxOn"]').checked;
        var pct = clamp(Number(propsEl.querySelector('[data-oe-f="boxAlpha"]').value) || 0, 0, 100);
        l.box = on ? propsEl.querySelector('[data-oe-f="boxColor"]').value.toUpperCase() + ("0" + Math.round(pct * 2.55).toString(16)).slice(-2).toUpperCase() : null;
        fillFields(["boxColor", "boxAlpha"]);
      } else if (k === "fitFrame") { l.fit = f.checked ? "frame" : "free"; renderProps(); propsEl.querySelector('[data-oe-f="fitFrame"]').focus(); }
      else if (f.type === "checkbox") l[k] = f.checked;
      else if (k === "end" || k === "width") l[k] = v.trim() === "" ? null : Number(v);
      else if (NUMBERS.indexOf(k) >= 0) l[k] = v.trim() === "" ? NaN : Number(v);
      else if (f.type === "color") l[k] = v.toUpperCase();
      else if (k === "align") { l.align = v; item.alignSet = true; }
      else if (k === "anchor") {
        // A new anchor starts the layer on its point, rather than carrying an offset measured from the old one.
        l.anchor = v; l.x = 0; l.y = 0; fillFields(["x", "y"]);
        // Until the person picks a side, text follows the anchor's side the way the server fills a missing align.
        if (l.type === "text" && !item.alignSet) { l.align = sideAlign(v); fillFields(["align"]); }
      } else if (k === "emoji") l.emoji = v.trim();
      else l[k] = v;
      changed();
      drawStage();
      renderList();
      if (k === "text") renderPlaceholders();
      showError("[data-oe-problem]", layerProblem(l));
    }
    propsEl.addEventListener("input", onField);

    propsEl.addEventListener("click", function (e) {
      if (e.target.closest("[data-oe-font-add]")) { propsEl.querySelector("[data-oe-font-file]").click(); return; }
      if (e.target.closest("[data-oe-change-image]")) {
        var item = items[sel];
        root.pickOverlay().then(function (a) {
          if (!a || items[sel] !== item) return;
          assets[a.sha256] = a;
          item.l.asset = a.sha256;
          changed();
          redraw();
        });
      }
    });
    propsEl.addEventListener("change", function (e) {
      var input = e.target.closest("[data-oe-font-file]");
      if (!input || !input.files.length) return;
      var file = input.files[0];
      var item = items[sel];
      input.value = "";
      var fd = new FormData();
      fd.append("name", file.name); // the server names the file after it, extension and all
      fd.append("file", file);
      setStatus("Uploading font…");
      showError("[data-oe-font-error]", "");
      request("/api/overlays/fonts", { method: "POST", body: fd }).then(function (made) {
        setStatus("");
        return loadFonts().then(function () {
          if (item && item.l.type === "text" && made.family) { item.l.font = made.family; changed(); }
          redraw();
        });
      }).catch(function (err) { setStatus(""); showError("[data-oe-font-error]", file.name + ": " + err.message); });
    });

    // ---- Adding layers.
    function add(raw) {
      if (items.length >= MAX_LAYERS) { showError("[data-oe-add-error]", "A style takes at most " + MAX_LAYERS + " layers."); return false; }
      items.push(slideLayer(raw));
      sel = items.length - 1;
      changed();
      return true;
    }
    function noAlphaCheck(a) { showError("[data-oe-add-error]", a && a.hasAlpha === false ? NO_ALPHA : ""); }

    dlg.querySelector(".oe-side").addEventListener("click", function (e) {
      var b = e.target.closest("[data-oe-add]");
      if (!b) return;
      var kind = b.dataset.oeAdd;
      showError("[data-oe-add-error]", "");
      if (kind === "text") { if (add({ type: "text", text: "Your text" })) { redraw(); propsEl.querySelector('[data-oe-f="text"]').select(); } }
      else if (kind === "emoji") {
        var input = $("[data-oe-emoji-in]");
        if (!isSingleEmoji(input.value)) { showError("[data-oe-add-error]", "Type or paste one emoji to add."); input.focus(); return; }
        add({ type: "emoji", emoji: input.value.trim() });
        input.value = "";
        redraw();
      } else if (kind === "image") {
        root.pickOverlay().then(function (a) {
          if (!a) return;
          assets[a.sha256] = a;
          if (add({ type: "image", asset: a.sha256 })) { redraw(); noAlphaCheck(a); }
        });
      } else {
        var preset = presets.filter(function (p) { return p.id === $("[data-oe-preset]").value; })[0];
        if (!preset) return;
        if (items.length + preset.layers.length > MAX_LAYERS) { showError("[data-oe-add-error]", "That preset would take the style past " + MAX_LAYERS + " layers."); return; }
        // A preset image with no asset (the frame) is filled from the library; picking nothing cancels the preset.
        var picked = null;
        var needs = preset.layers.some(function (l) { return l.type === "image" && !l.asset; });
        (needs ? root.pickOverlay() : Promise.resolve(null)).then(function (a) {
          if (needs && !a) return;
          if (a) { assets[a.sha256] = a; picked = a; }
          preset.layers.forEach(function (l) { add(l.type === "image" && !l.asset ? Object.assign({}, l, { asset: a.sha256 }) : JSON.parse(JSON.stringify(l))); });
          redraw();
          noAlphaCheck(picked);
        });
      }
    });

    // ---- Placeholders: one optional preview text box per {name}, used on the stage and by Exact preview.
    function renderPlaceholders() {
      var names = [];
      items.forEach(function (it) {
        if (it.l.type !== "text") return;
        (String(it.l.text).match(PLACEHOLDER) || []).forEach(function (m) { var n = m.slice(1, -1); if (names.indexOf(n) < 0) names.push(n); });
      });
      if (names.join() === ptextNames) return;
      ptextNames = names.join();
      var box = $("[data-oe-ptext]");
      box.innerHTML = names.length ? '<p class="muted oe-note">Preview text for placeholders (optional):</p>' + names.map(function (n) {
        return '<label class="oe-inline">{' + esc(n) + '} <input type="text" maxlength="' + MAX_TEXT + '" data-oe-pname="' + esc(n) + '"></label>';
      }).join("") : "";
      box.querySelectorAll("[data-oe-pname]").forEach(function (i) { i.value = ptext[i.dataset.oePname] || ""; });
    }
    $("[data-oe-ptext]").addEventListener("input", function (e) {
      var i = e.target.closest("[data-oe-pname]");
      if (i) { ptext[i.dataset.oePname] = i.value; drawStage(); }
    });

    // ---- Exact preview: the server draws one frame with the same ffmpeg graph a real edit uses.
    $("[data-oe-preview-btn]").addEventListener("click", function () {
      var btn = this;
      var overlayText = {};
      Object.keys(ptext).forEach(function (n) { if (ptext[n].trim() && ptextNames.split(",").indexOf(n) >= 0) overlayText[n] = ptext[n]; });
      var body = { layers: items.map(function (it) { return it.l; }), t: Math.max(0, Number($("[data-oe-t]").value) || 0) };
      if (Object.keys(overlayText).length) body.overlayText = overlayText;
      btn.disabled = true;
      showError("[data-oe-preview-error]", "");
      fetch("/api/overlays/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(function (res) {
        if (!res.ok) return res.json().catch(function () { return {}; }).then(function (b) { throw new Error(b.error || "Preview failed (" + res.status + ")."); });
        var notes = [];
        // A header that can't be read is said so, rather than passing for a preview with nothing to note.
        try { notes = JSON.parse(decodeURIComponent(res.headers.get("x-overlay-notes") || "%5B%5D")); } catch (err) { notes = null; }
        if (!Array.isArray(notes)) notes = ["Couldn't read the preview notes, so there may be warnings not shown here."];
        return res.blob().then(function (blob) {
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          previewUrl = URL.createObjectURL(blob);
          $("[data-oe-preview-img]").src = previewUrl;
          $("[data-oe-notes]").innerHTML = notes.map(function (n) { return "<li>" + esc(n) + "</li>"; }).join("");
          $("[data-oe-preview]").hidden = false;
        });
      }).catch(function (err) { showError("[data-oe-preview-error]", err.message); }).then(function () { btn.disabled = false; });
    });

    // ---- Save, close.
    $("[data-oe-save]").addEventListener("click", function () {
      var btn = this;
      for (var i = 0; i < items.length; i++) {
        var bad = layerProblem(items[i].l);
        if (bad) { select(i); showError("[data-oe-save-error]", summary(items[i].l) + ": " + bad); return; }
      }
      btn.disabled = true;
      showError("[data-oe-save-error]", "");
      setStatus("Saving…");
      var saving = photo
        ? opts.save(items.map(function (it) { var l = {}; Object.keys(it.l).forEach(function (k) { l[k] = it.l[k]; }); l.start = 0; l.end = null; l.fadeSec = 0; return l; })).then(function (saved) { return { layers: saved }; })
        : request("/api/styles/" + encodeURIComponent(style.id) + "/layers", {
          method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ layers: items.map(function (it) { return it.l; }) }),
        });
      saving.then(function (view) {
        // The server's copy, defaults filled in, keeping which side each text was explicitly given.
        var kept = items;
        items = (view.layers || []).map(function (l, j) { var it = slideLayer(l); if (kept[j]) it.alignSet = kept[j].alignSet; return it; });
        dirty = false;
        setStatus("Saved.");
        redraw();
        if (onSaved) onSaved();
      }, function (err) { setStatus(""); showError("[data-oe-save-error]", err.message); }).then(function () { btn.disabled = false; });
    });

    function mayClose() { return !dirty || root.confirm("Close without saving your overlay changes?"); }
    dlg.querySelectorAll("[data-oe-close]").forEach(function (b) { b.addEventListener("click", function () { if (mayClose()) dlg.close(); }); });
    dlg.addEventListener("cancel", function (e) { if (!mayClose()) e.preventDefault(); });
    $("[data-oe-guide]").addEventListener("change", drawStage);
    var resize = root.ResizeObserver ? new ResizeObserver(fitStage) : null;
    // Text is measured and drawn again once a font arrives.
    var onFonts = function () {
      if (drag) return;
      drawStage(); renderList();
      // Only the note at the top of the panel changes; rebuilding it would take focus out of a field being typed in.
      var it = items[sel];
      var note = propsEl.querySelector(":scope > .note");
      if (it && it.l.type === "text" && (stageNote(it.l) ? !note : note)) renderProps();
    };
    onFontReady.push(onFonts);
    dlg.addEventListener("close", function () {
      if (resize) resize.disconnect();
      onFontReady.splice(onFontReady.indexOf(onFonts), 1);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      dlg.remove();
      // Saving redraws the style cards, so the button that opened the editor may have been replaced.
      var back = opener && opener !== document.body && opener.isConnected ? opener : document.querySelector('[data-overlays-style="' + CSS.escape(style.id) + '"]');
      if (back) back.focus();
    });

    function loadFonts() {
      return request("/api/overlays/fonts").then(function (b) {
        fonts = b.fonts || [];
        fontsListed = true;
        fonts.forEach(function (f) { if (faces[f.family] === "failed") delete faces[f.family]; });
      });
    }

    document.body.appendChild(dlg);
    dlg.showModal();
    if (resize) resize.observe(stageEl);
    fitStage();
    redraw();
    $("[data-oe-add]").focus();
    Promise.all([
      loadFonts(),
      request("/api/overlays/assets").then(function (b) { (b.assets || []).forEach(function (a) { assets[a.sha256] = a; }); }),
      request("/api/overlays/presets").then(function (b) {
        presets = b.presets || [];
        $("[data-oe-preset]").innerHTML = presets.map(function (p) { return '<option value="' + esc(p.id) + '">' + esc(p.name) + "</option>"; }).join("");
      }),
    ]).catch(function (err) { showError("[data-oe-add-error]", err.message); }).then(function () {
      if (!dlg.isConnected) return;
      drawStage(); renderList(); renderProps();
    });
  }

  root.openOverlayEditor = openOverlayEditor;
})(window);
