// The @ picker and tag colours for every free-text field. A field opts in with data-tags="picker" (typing @ offers the
// resources of its account set — data-tags-set="<id>", or data-tags-set-from="<id of a select>", else the default set —
// plus the External Resources) or data-tags="mention" (a caption: no picker, ^@mentions coloured and a plain @ marked).
// Fields are found as they're drawn, so a list redrawn from innerHTML gets the picker again by itself.
// The pure helpers (tokens, query, insert) are what the tests run; the rest needs a document.
(function (root) {
  "use strict";
  // A tag starts at the beginning or after whitespace or ( , ; — the same rule as src/mentions.ts.
  var START = "(^|[\\s(,;])";
  var TAG = "[a-z0-9][a-z0-9-]{0,31}";
  var HANDLE = "[A-Za-z0-9_.]*[A-Za-z0-9_]";

  /** The tags and mentions in text: { start, end, type: "tag" | "mention" | "unknown" }, in order. */
  function tokens(text, known) {
    var out = [];
    var re = new RegExp(START + "(\\^@" + HANDLE + "|@" + TAG + "(?![a-z0-9-]))", "gi");
    var m;
    while ((m = re.exec(text))) {
      var start = m.index + m[1].length;
      var word = m[2];
      var type = word.charAt(0) === "^" ? "mention" : known.indexOf(word.slice(1).toLowerCase()) >= 0 ? "tag" : "unknown";
      out.push({ start: start, end: start + word.length, type: type });
      if (m[0].length === 0) re.lastIndex++;
    }
    return out;
  }

  /** The partial tag just before the caret ("" right after an @ at a tag start), or null when the caret isn't in one. */
  function query(text, caret) {
    var before = text.slice(0, caret);
    var m = new RegExp(START + "@([a-z0-9-]{0,32})$", "i").exec(before);
    if (!m) return null;
    var after = text.slice(caret);
    if (/^[a-z0-9-]/i.test(after)) return null;
    return m[2];
  }

  /** The text with the partial tag at the caret replaced by @tag (and a space when nothing follows), and the new caret. */
  function insert(text, caret, tag) {
    var q = query(text, caret);
    var from = caret - (q === null ? 0 : q.length + 1);
    var rest = text.slice(caret);
    var add = "@" + tag + (rest.length ? "" : " ");
    return { text: text.slice(0, from) + add + rest, caret: from + add.length };
  }

  var api = { tokens: tokens, query: query, insert: insert };
  root.FreePosterTags = api;
  if (typeof document === "undefined") return;

  // ---- in the page ----

  var cache = {}; // set id ("" for the default) -> { at, tags }
  function setOf(field) {
    if (field.dataset.tagsSetFrom) {
      var el = document.getElementById(field.dataset.tagsSetFrom);
      return el ? el.value : "";
    }
    return field.dataset.tagsSet || "";
  }
  function tagsFor(set, then) {
    var c = cache[set];
    if (c && Date.now() - c.at < 10000) return then(c.tags);
    fetch("/api/tags?set=" + encodeURIComponent(set)).then(function (r) { return r.ok ? r.json() : { tags: [] }; })
      .then(function (body) { cache[set] = { at: Date.now(), tags: body.tags || [] }; then(cache[set].tags); })
      .catch(function () { then([]); });
  }
  function esc(s) { return s.replace(/[&<>"]/g, function (ch) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]; }); }

  var COPY = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "lineHeight", "textTransform", "wordSpacing", "textIndent",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "boxSizing"];

  function paint(field) {
    var mirror = field.tfMirror;
    if (!mirror) return;
    field.tfPainted = field.value;
    var mentionOnly = field.dataset.tags === "mention";
    var draw = function (known) {
      var text = field.value;
      var toks = tokens(text, known);
      var html = "", at = 0, unknown = [];
      toks.forEach(function (t) {
        var type = mentionOnly && t.type !== "mention" ? "unknown" : t.type;
        if (type === "unknown") unknown.push(text.slice(t.start, t.end));
        html += esc(text.slice(at, t.start)) + '<span class="tf-' + type + '">' + esc(text.slice(t.start, t.end)) + "</span>";
        at = t.end;
      });
      mirror.innerHTML = html + esc(text.slice(at)) + (field.tagName === "TEXTAREA" ? "\n " : "");
      mirror.scrollTop = field.scrollTop;
      mirror.scrollLeft = field.scrollLeft;
      if (unknown.length) field.setAttribute("data-tags-hint", mentionOnly ? "write ^@name for a mention" : "no resource tagged " + unknown.join(", "));
      else field.removeAttribute("data-tags-hint");
      field.title = field.getAttribute("data-tags-hint") || field.tfTitle || "";
    };
    if (mentionOnly) draw([]);
    else tagsFor(setOf(field), function (tags) { draw(tags.map(function (t) { return t.tag; })); });
  }

  function enhance(field) {
    if (field.tfMirror || !field.parentNode) return;
    var wrap = document.createElement("div");
    wrap.className = "tf-wrap" + (field.tagName === "TEXTAREA" ? "" : " tf-line");
    var mirror = document.createElement("div");
    mirror.className = "tf-mirror";
    mirror.setAttribute("aria-hidden", "true");
    field.parentNode.insertBefore(wrap, field);
    wrap.appendChild(mirror);
    wrap.appendChild(field);
    var cs = getComputedStyle(field);
    COPY.forEach(function (k) { mirror.style[k] = cs[k]; });
    mirror.style.borderColor = "transparent";
    mirror.style.borderStyle = "solid";
    field.classList.add("tf-field");
    field.tfMirror = mirror;
    field.tfTitle = field.title;
    paint(field);
  }

  // The picker: one list, shown under the field being typed in.
  var list = null, listFor = null, items = [], active = 0;
  function closeList() { if (list) list.remove(); list = null; listFor = null; items = []; }
  function choose(i) {
    var field = listFor, item = items[i];
    if (!field || !item) return closeList();
    var r = insert(field.value, field.selectionStart, item.tag);
    field.value = r.text;
    field.setSelectionRange(r.caret, r.caret);
    closeList();
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
  }
  function drawList() {
    if (!list) return;
    list.innerHTML = items.length ? items.map(function (t, i) {
      return '<div role="option" class="tf-item' + (i === active ? " on" : "") + '" data-tf-i="' + i + '" aria-selected="' + (i === active) + '">'
        + '<span class="tf-kind">' + esc(t.kind) + (t.external ? " · link" : "") + "</span> @" + esc(t.tag)
        + (t.name && t.name !== t.tag ? ' <span class="tf-name">' + esc(t.name) + "</span>" : "") + "</div>";
    }).join("") : '<div class="tf-none">No resource matches. Add one in Resources or External Resources.</div>';
  }
  function openList(field, q) {
    tagsFor(setOf(field), function (tags) {
      if (document.activeElement !== field || query(field.value, field.selectionStart) !== q) return;
      var want = q.toLowerCase();
      items = tags.filter(function (t) { return t.tag.indexOf(want) === 0 || (t.name || "").toLowerCase().indexOf(want) >= 0; }).slice(0, 8);
      active = 0;
      if (!list || listFor !== field) {
        closeList();
        list = document.createElement("div");
        list.className = "tf-list";
        list.setAttribute("role", "listbox");
        list.addEventListener("mousedown", function (e) {
          var it = e.target.closest("[data-tf-i]");
          if (it) { e.preventDefault(); choose(Number(it.dataset.tfI)); }
        });
        field.parentNode.appendChild(list);
        listFor = field;
      }
      drawList();
    });
  }
  function update(field) {
    paint(field);
    if (field.dataset.tags !== "picker") return;
    var q = query(field.value, field.selectionStart);
    if (q === null) { if (listFor === field) closeList(); return; }
    openList(field, q);
  }

  var FIELDS = "[data-tags]";
  document.addEventListener("input", function (e) { var f = e.target.closest && e.target.closest(FIELDS); if (f) { enhance(f); update(f); } });
  document.addEventListener("click", function (e) { var f = e.target.closest && e.target.closest(FIELDS); if (f && f.dataset.tags === "picker") update(f); });
  document.addEventListener("focusout", function (e) { if (listFor && e.target === listFor) setTimeout(closeList, 0); });
  document.addEventListener("scroll", function (e) {
    var f = e.target;
    if (f && f.tfMirror) { f.tfMirror.scrollTop = f.scrollTop; f.tfMirror.scrollLeft = f.scrollLeft; }
  }, true);
  document.addEventListener("keydown", function (e) {
    if (!list || e.target !== listFor) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!items.length) return;
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      drawList();
    } else if ((e.key === "Enter" || e.key === "Tab") && items.length) {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeList();
    }
  }, true);

  // Fields drawn later (lists redrawn from innerHTML) get their colours as soon as they appear.
  var scan = function (node) {
    if (node.nodeType !== 1) return;
    if (node.matches(FIELDS)) enhance(node);
    node.querySelectorAll(FIELDS).forEach(enhance);
  };
  var start = function () {
    scan(document.body);
    new MutationObserver(function (records) {
      records.forEach(function (r) { r.addedNodes.forEach(scan); });
    }).observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
  // A value set from code (a form filled in, a caption cleared after posting) doesn't fire input: repaint those too.
  setInterval(function () {
    document.querySelectorAll(".tf-field").forEach(function (f) {
      if (f.tfPainted !== f.value) { f.tfPainted = f.value; paint(f); }
    });
  }, 700);
  // A value set from code (a form filled in) is repainted when the field is next focused.
  document.addEventListener("focusin", function (e) { var f = e.target.closest && e.target.closest(FIELDS); if (f) { enhance(f); paint(f); } });
})(typeof globalThis !== "undefined" ? globalThis : this);
