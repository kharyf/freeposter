// The Overlay Library: transparent PNG/WebP images any account set and any editing style can use as overlays. Shown in the
// Resources tab (mountOverlayLibrary) and as a picker for the editor (pickOverlay). A classic script, like campaign-rows.js.
// None of its requests carry an account set: the library is shared.
(function (root) {
  var API = "/api/overlays/assets";
  var ACCEPT = "image/png,image/webp";
  var DELETE_NOTE = "Styles and edits already using this image keep it.";
  var ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ESCAPES[c]; });
  }

  function listAssets() {
    return fetch(API).then(function (res) {
      if (!res.ok) throw new Error("Could not load the overlay library.");
      return res.json();
    }).then(function (body) { return body.assets || []; });
  }

  function uploadFile(file) {
    var fd = new FormData();
    fd.append("name", file.name.replace(/\.[^.]+$/, "") || file.name);
    fd.append("file", file);
    return fetch(API, { method: "POST", body: fd }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw new Error(body.error || "Upload failed (" + res.status + ").");
        return body;
      });
    });
  }

  /** Uploads each file in turn; resolves to { uploaded: [assets], errors: ["name: reason", ...] }. */
  function uploadAll(files) {
    var out = { uploaded: [], errors: [] };
    return files.reduce(function (p, f) {
      return p.then(function () {
        return uploadFile(f).then(function (a) { out.uploaded.push(a); }, function (e) { out.errors.push(f.name + ": " + e.message); });
      });
    }, Promise.resolve()).then(function () { return out; });
  }

  function card(a, opts) {
    var facts = a.width + "×" + a.height;
    var badge = a.hasAlpha ? "" : '<span class="ol-badge" title="This image is fully opaque, so it will cover what is behind it.">No transparency</span>';
    var thumb = '<div class="ol-thumb"><img src="' + esc(a.url) + '" alt="' + esc(a.name) + '" loading="lazy"></div>';
    var info = '<div class="ol-name">' + esc(a.name) + '</div><div class="muted">' + esc(facts) + "</div>" + badge;
    if (opts.pick) {
      return '<section class="ol-card" data-sha="' + esc(a.sha256) + '"><button type="button" class="ol-pick" data-ol-pick="' +
        esc(a.sha256) + '" aria-label="Use ' + esc(a.name) + '">' + thumb + info + "</button></section>";
    }
    var del = '<div class="ol-actions"><button type="button" data-ol-delete="' + esc(a.sha256) + '" data-name="' + esc(a.name) +
      '" aria-label="Delete ' + esc(a.name) + '">Delete</button></div>';
    return '<section class="ol-card" data-sha="' + esc(a.sha256) + '">' + thumb + info + del + "</section>";
  }

  function gridHtml(assets, opts) {
    if (!assets.length) return '<div class="muted">No overlay images yet. Add a transparent PNG or WebP.</div>';
    return '<div class="ol-grid">' + assets.map(function (a) { return card(a, opts); }).join("") + "</div>";
  }

  function hasFiles(e) { return Array.prototype.indexOf.call((e.dataTransfer && e.dataTransfer.types) || [], "Files") >= 0; }

  var TOOLS =
    '<div class="res-tools"><button type="button" data-ol-add>Add overlay image</button>' +
    '<input type="file" accept="' + ACCEPT + '" multiple hidden data-ol-file aria-label="Add overlay image">' +
    '<span class="res-uploading" data-ol-status></span></div>' +
    '<div class="ol-error" data-ol-error role="alert" hidden></div>';

  /**
   * The upload wiring both views share: the Add button, the hidden file input, the inline error list and a busy state that
   * stops batches overlapping. `after(result)` runs once a batch is done and the grid reloaded.
   */
  function wireUploads(el, reload, after) {
    var fileInput = el.querySelector("[data-ol-file]");
    var addBtn = el.querySelector("[data-ol-add]");
    var statusEl = el.querySelector("[data-ol-status]");
    var errEl = el.querySelector("[data-ol-error]");
    var busy = false;
    var api = {
      showError: function (text) { errEl.textContent = text || ""; errEl.hidden = !text; },
      upload: function (files) {
        if (busy || !files.length) return;
        busy = true;
        addBtn.disabled = true;
        api.showError("");
        statusEl.textContent = "Uploading…";
        uploadAll(files).then(function (result) {
          busy = false;
          addBtn.disabled = false;
          statusEl.textContent = "";
          api.showError(result.errors.join("\n"));
          return reload().then(function () { if (after) after(result); });
        });
      },
    };
    addBtn.addEventListener("click", function () { fileInput.click(); });
    fileInput.addEventListener("change", function () {
      var files = Array.prototype.slice.call(fileInput.files);
      fileInput.value = "";
      api.upload(files);
    });
    return api;
  }

  /** Renders the library into `el` and keeps it live. Safe to call again: it just reloads. */
  function mountOverlayLibrary(el) {
    if (!el.dataset.olMounted) {
      el.dataset.olMounted = "1";
      el.innerHTML = '<div class="ol-lib">' + TOOLS + '<div data-ol-body></div></div>';
      var lib = el.querySelector(".ol-lib");
      var bodyEl = el.querySelector("[data-ol-body]");
      var ui;
      var load = function () {
        return listAssets().then(function (assets) { bodyEl.innerHTML = gridHtml(assets, {}); })
          .catch(function (e) { ui.showError(e.message); });
      };
      ui = wireUploads(el, load);
      el._olReload = load;

      bodyEl.addEventListener("click", function (e) {
        var btn = e.target.closest("[data-ol-delete]");
        if (!btn) return;
        if (!root.confirm('Delete "' + btn.dataset.name + '" from the Overlay Library? ' + DELETE_NOTE)) return;
        ui.showError("");
        fetch(API + "/" + encodeURIComponent(btn.dataset.olDelete), { method: "DELETE" }).then(function (res) {
          if (res.ok || res.status === 404) return load();
          return res.json().catch(function () { return {}; }).then(function (b) { ui.showError(b.error || "Could not delete the image."); });
        }).catch(function (err) { ui.showError(err.message); });
      });
      ["dragover", "dragleave", "drop"].forEach(function (ev) {
        lib.addEventListener(ev, function (e) {
          if (ev === "dragleave") { if (!lib.contains(e.relatedTarget)) lib.classList.remove("dragging"); return; }
          if (!hasFiles(e)) return;
          e.preventDefault();
          if (ev === "dragover") lib.classList.add("dragging");
          else { lib.classList.remove("dragging"); ui.upload(Array.prototype.slice.call(e.dataTransfer.files)); }
        });
      });
    }
    return el._olReload();
  }

  /** A modal grid of the library with an upload button. Resolves to the chosen asset, or null when closed. */
  function pickOverlay() {
    return new Promise(function (resolve) {
      var dlg = document.createElement("dialog");
      dlg.className = "cp-dialog ol-dialog";
      dlg.setAttribute("aria-labelledby", "olPickTitle");
      dlg.innerHTML = '<h2 id="olPickTitle">Choose an overlay image</h2>' + TOOLS + '<div data-ol-body></div>' +
        '<div class="cp-buttons row" style="margin-top:12px"><button type="button" data-ol-cancel>Cancel</button></div>';
      var assets = [];
      var chosen = null;
      var selected = "";
      var bodyEl = dlg.querySelector("[data-ol-body]");
      var ui;
      var load = function () {
        return listAssets().then(function (a) {
          assets = a;
          bodyEl.innerHTML = gridHtml(a, { pick: true });
          var sel = selected && bodyEl.querySelector('[data-ol-pick="' + selected + '"]');
          if (sel) { sel.classList.add("selected"); sel.focus(); }
        }).catch(function (e) { ui.showError(e.message); });
      };
      // After an upload the new image is highlighted and focused, so Enter confirms it.
      ui = wireUploads(dlg, load, function (result) {
        var last = result.uploaded[result.uploaded.length - 1];
        if (last) { selected = last.sha256; return load(); }
      });
      bodyEl.addEventListener("click", function (e) {
        var btn = e.target.closest("[data-ol-pick]");
        if (!btn) return;
        chosen = assets.filter(function (a) { return a.sha256 === btn.dataset.olPick; })[0] || null;
        dlg.close();
      });
      dlg.querySelector("[data-ol-cancel]").addEventListener("click", function () { dlg.close(); });
      dlg.addEventListener("close", function () { dlg.remove(); resolve(chosen); });
      document.body.appendChild(dlg);
      dlg.showModal();
      void load();
    });
  }

  root.mountOverlayLibrary = mountOverlayLibrary;
  root.pickOverlay = pickOverlay;
})(window);
