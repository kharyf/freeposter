// The campaign table's rules: which styles and models a row offers, what a change does to the rest of the row, and why
// a row isn't in the schedule yet. Pure functions, no DOM; the Campaigns tab delegates to this. Every function that
// changes a row returns a new one. Mirrors rowIssues in src/campaigns/rows.ts (same texts, same order).
(function (root) {
  var CLAUDE_GROUP = "claude";
  var GOOGLE_GROUP = "google";

  function isLemo(style) { return style !== null && style !== undefined && style.indexOf("lemo:") === 0; }
  function isClaudeModel(model) { return model !== null && model !== undefined && model.indexOf("claude:") === 0; }
  /** A model a film agent FreePoster starts can run: Claude (Claude Code) or Google AI (the Antigravity CLI). */
  function isFilmModel(model) { return isClaudeModel(model) || (model !== null && model !== undefined && model.indexOf("google:") === 0); }

  /** Whether Claude is connected under AI Providers: the server lists only connected providers' models. */
  function claudeConnected(ctx) {
    return ctx.models.some(function (p) { return p.provider === CLAUDE_GROUP; });
  }

  /** Whether a film agent (Claude, or Google AI's Gemini) is connected under AI Providers. */
  function filmAgentConnected(ctx) {
    return ctx.models.some(function (p) { return p.provider === CLAUDE_GROUP || p.provider === GOOGLE_GROUP; });
  }

  /** Whether the server's model lists hold this model (they hold only the models left in use under AI Providers). */
  function offered(ctx, id) {
    return !!id && ctx.models.some(function (p) { return p.models.some(function (m) { return m.id === id; }); });
  }

  /** The model a row switches to when it needs a film agent: the settings' own while it's on offer, else the first one offered. */
  function defaultFilm(ctx) {
    var want = ctx.defaultFilm || ctx.defaultClaude;
    if (isFilmModel(want) && offered(ctx, want)) return want;
    var film = "";
    ctx.models.forEach(function (p) { p.models.forEach(function (m) { if (!film && isFilmModel(m.id)) film = m.id; }); });
    return film || want;
  }

  /** The Origin choices: Agent (a film Claude or Gemini makes) only while one is connected, or when the row already is one. */
  function originOptions(row, ctx) {
    var out = [{ value: "create", label: "Create" }, { value: "drive", label: "Drive" }];
    if (row.origin === "agent" || filmAgentConnected(ctx)) out.push({ value: "agent", label: "Agent" });
    return out;
  }

  function showModelColumn(rows) {
    return rows.some(function (r) { return r.origin === "create" || r.origin === "agent"; });
  }

  /** Whether a row's video is made by WanGP, so its video model is used: a Create row with a FreePoster editing style. */
  /** The Pure Gameplay built-in style: campaign Create and Agent rows only, made from footage (never WanGP). */
  var GAMEPLAY = "pure-gameplay";
  var CAMPAIGN_ONLY = "Pure Gameplay is only made from a campaign row";
  function usesVideoModel(row) { return row.origin === "create" && !isLemo(row.style) && row.style !== GAMEPLAY; }

  /** The Video Model column: while WanGP's models are on offer, or a row still names one. */
  function showVideoModelColumn(rows, ctx) {
    var offer = ctx.videoModels && ctx.videoModels.models.length > 0;
    return rows.some(function (r) { return usesVideoModel(r) && (offer || (r.videoModel !== null && r.videoModel !== undefined)); });
  }

  /**
   * The Video Model dropdown: Setup's WanGP model first (a row that picks none uses it), then each WanGP model left in
   * use. One the row names that's no longer on offer stays listed, marked.
   */
  function videoModelOptions(row, ctx) {
    if (!usesVideoModel(row)) return [];
    var v = ctx.videoModels || { models: [], fallback: "" };
    var groups = [{ label: "", options: [{ value: "", label: v.fallback ? "Setup's model (" + v.fallback + ")" : "Setup's model (none set)" }] }];
    if (v.models.length) groups.push({ label: "WanGP", options: v.models.map(function (m) { return { value: m.id, label: m.name }; }) });
    var m = row.videoModel;
    if (m !== null && m !== undefined && !v.models.some(function (x) { return x.id === m; })) {
      groups[groups.length - 1].options.push({ value: m, label: m.replace(/^wangp:/, "") + " (not available)", selected: true });
    }
    return groups;
  }

  /** The Lemo styles, grouped by category. None at all when the library has none (the row's issues say why). */
  function lemoGroups(ctx, row) {
    if (!ctx.lemo.length) return [];
    var cats = {};
    var loose = []; // a style without a category: its own group, after the categorised ones
    ctx.lemo.forEach(function (l) {
      if (l.category === null || l.category === undefined || l.category === "") loose.push(l);
      else (cats[l.category] = cats[l.category] || []).push(l);
    });
    var gemini = row && row.model ? row.model.indexOf("google:") === 0 : !claudeConnected(ctx) && filmAgentConnected(ctx);
    var prefix = "Lemo-Opuscar films (" + (gemini ? "Gemini" : "Claude") + ")";
    var group = function (label, list) {
      var items = list.slice().sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
      return {
        label: label,
        options: items.map(function (l) { return { value: l.key, label: l.name, title: l.description }; }),
      };
    };
    var groups = Object.keys(cats).sort().map(function (cat) { return group(prefix + ": " + cat, cats[cat]); });
    if (loose.length) groups.push(group(prefix, loose));
    return groups;
  }

  function styleGroups(row, ctx) {
    var groups = [];
    var freePoster = { label: "FreePoster edits", options: ctx.styles.map(function (s) { return { value: s.id, label: s.name }; }) };
    // An Agent row's agent writes a Pure Gameplay script or films a Lemo look; a Drive file can't be Pure Gameplay.
    var gameplay = { label: "FreePoster edits", options: freePoster.options.filter(function (o) { return o.value === GAMEPLAY; }) };
    if (row.origin === "drive") groups.push({ label: freePoster.label, options: freePoster.options.filter(function (o) { return o.value !== GAMEPLAY; }) });
    else if (row.origin === "agent") groups = (gameplay.options.length ? [gameplay] : []).concat(lemoGroups(ctx, row));
    // A Create row offers the Lemo styles only once its model is a film-agent model: never shown greyed out, just not there.
    else groups = [freePoster].concat(isFilmModel(row.model) ? lemoGroups(ctx, row) : []);
    var s = row.style;
    if (s !== null && s !== undefined) {
      var listed = groups.some(function (g) { return g.options.some(function (o) { return o.value === s; }); });
      if (!listed) {
        var option;
        var known = isLemo(s) ? ctx.lemo.filter(function (l) { return l.key === s; })[0] : ctx.styles.filter(function (x) { return x.id === s; })[0];
        // A style the table can't offer on this row (a saved one from before) keeps its name and is shown, never dropped.
        if (known) option = { value: s, label: known.name, selected: true };
        else option = { value: s, label: s + (isLemo(s) ? " (no longer in Lemo-Opuscar)" : " (gone)"), selected: true };
        if (!groups.length) groups.push({ label: "", options: [] });
        groups[groups.length - 1].options.push(option);
      }
    }
    return groups;
  }

  /**
   * The Model dropdown's groups: each provider that offers something, and no "Use AI settings" any more — a row names
   * its model. A row with none says so (with models to pick from it can't be saved like that); with none on offer at
   * all (no AI connected) it says that, and the server lets a model-less row through.
   */
  function modelOptions(row, ctx) {
    if (row.origin === "drive") return [];
    var agent = row.origin === "agent";
    var groups = [];
    ctx.models.forEach(function (p) {
      if (agent && p.provider !== CLAUDE_GROUP && p.provider !== GOOGLE_GROUP) return;
      if (!p.models.length) return;
      groups.push({ label: p.label, options: p.models.map(function (m) { return { value: m.id, label: m.name }; }) });
    });
    if (row.model === null || row.model === undefined) {
      groups.unshift({ label: "", options: [{ value: "", label: groups.length ? "Choose a model" : "No AI model available" }] });
      return groups;
    }
    var m = row.model;
    if (!groups.some(function (g) { return g.options.some(function (o) { return o.value === m; }); })) {
      if (!groups.length) groups.push({ label: "", options: [] });
      groups[groups.length - 1].options.push({ value: m, label: m + " (not available)", selected: true });
    }
    return groups;
  }

  /** A row whose model films it (an Agent row, or a Create row with a Lemo style): its fallback must be a film agent too. */
  function isFilmRow(row) { return row.origin === "agent" || (row.origin === "create" && isLemo(row.style)); }

  /**
   * The Secondary Model dropdown: None first (no fallback), then each provider's models but the row's primary; a film
   * row's only Claude and Gemini. One the row names that's no longer on offer stays listed, marked.
   */
  function secondaryModelOptions(row, ctx) {
    if (row.origin === "drive") return [];
    var film = isFilmRow(row);
    var groups = [{ label: "", options: [{ value: "", label: "None" }] }];
    ctx.models.forEach(function (p) {
      if (film && p.provider !== CLAUDE_GROUP && p.provider !== GOOGLE_GROUP) return;
      var opts = p.models.filter(function (m) { return m.id !== row.model; }).map(function (m) { return { value: m.id, label: m.name }; });
      if (opts.length) groups.push({ label: p.label, options: opts });
    });
    var m = row.secondaryModel;
    if (m !== null && m !== undefined && !groups.some(function (g) { return g.options.some(function (o) { return o.value === m; }); })) {
      groups[groups.length - 1].options.push({ value: m, label: m + " (not available)", selected: true });
    }
    return groups;
  }

  /**
   * The Sound dropdown: no sound, then each sound in the library (the folder chosen in Setup). One the row names that's
   * no longer in the library stays listed, marked, so it's never dropped silently (the row then can't run).
   */
  function soundOptions(row, ctx) {
    var list = ctx.sounds || [];
    var opts = [{ value: "", label: list.length ? "No sound" : "No sound (no library set up)" }]
      .concat(list.map(function (s) { return { value: s, label: s }; }));
    var s = row.sound;
    if (s !== null && s !== undefined && s !== "" && list.indexOf(s) < 0) opts.push({ value: s, label: s + " (not in the sound library)", selected: true });
    return [{ label: "", options: opts }];
  }

  /** A Create row with a Slideshow style (whether it posts tagged images or draws them with a Photo Style). */
  function isSlideshowRow(r, ctx) {
    return r.origin === "create" && ctx.styles.some(function (s) { return s.id === r.style && s.photos; });
  }

  /** A Slideshow row posting tagged images: a photo carousel, its length how many photos (1 to 35). A Photo Style row's length is seconds. */
  function isPhotoRow(r, ctx) {
    return isSlideshowRow(r, ctx) && (r.photoStyle === null || r.photoStyle === undefined);
  }

  /** The Photo Style column shows while any row is a Create row with a Slideshow style. */
  function showPhotoStyleColumn(rows, ctx) {
    return rows.some(function (r) { return isSlideshowRow(r, ctx); });
  }

  /** The Photo Style dropdown: tagged images (none), then each saved Photo Style; a deleted one the row still names stays, flagged. */
  function photoStyleOptions(row, ctx) {
    if (!isSlideshowRow(row, ctx)) return [];
    var cur = row.photoStyle === undefined ? null : row.photoStyle;
    var list = ctx.photoStyles || [];
    var out = [{ value: "", label: "Tagged images", selected: cur === null }];
    list.forEach(function (p) { out.push({ value: p.id, label: p.name, selected: p.id === cur }); });
    if (cur !== null && !list.some(function (p) { return p.id === cur; })) out.push({ value: cur, label: cur + " (deleted)", selected: true });
    return out;
  }

  /** The row after the user changed one field. `flash` ("model" or "style") asks the table to highlight the cell it just switched. */
  function applyChange(row, field, value, ctx) {
    var next = structuredClone(row);
    var flash;
    if (field === "model" || field === "secondaryModel" || field === "videoModel" || field === "sound" || field === "photoStyle") next[field] = value === "" ? null : value;
    else next[field] = value;
    if (field === "style" && row.origin === "create" && isLemo(value) && next.model === null) {
      next.model = defaultFilm(ctx);
      flash = "model";
    }
    if (field === "origin" && value === "agent" && next.model !== null && !isFilmModel(next.model)) {
      next.model = defaultFilm(ctx);
      flash = "model";
    }
    // A Create row's null model means the AI settings, which can't write a Lemo film: it gets the default film model.
    if (field === "origin" && value === "create" && isLemo(next.style) && next.model === null) {
      next.model = defaultFilm(ctx);
      flash = "model";
    }
    // A Create row offers a Lemo style only with a film-agent model: switching off one takes the default edit.
    if (field === "model" && next.origin === "create" && !isFilmModel(next.model) && isLemo(next.style) && ctx.defaultStyle) {
      next.style = ctx.defaultStyle;
      flash = "style";
    }
    // The fallback is never the primary itself, and a film row's is a film agent: one that no longer fits is dropped.
    var second = next.secondaryModel;
    if (second !== null && second !== undefined && field !== "secondaryModel" && (second === next.model || (isFilmRow(next) && !isFilmModel(second)))) {
      next.secondaryModel = null;
      flash = flash || "secondaryModel";
    }
    // A Photo Style goes only on a Slideshow row: one that stops being one drops it.
    if (next.photoStyle !== null && next.photoStyle !== undefined && !isSlideshowRow(next, ctx)) {
      next.photoStyle = null;
      flash = flash || "photoStyle";
    }
    // Seconds and photos aren't the same length: switching between a video and a Slideshow row starts the length afresh
    // (1 photo, or 30 seconds) rather than reading 30 seconds as 30 photos.
    if ((field === "style" || field === "origin" || field === "photoStyle") && next.sec !== null && next.sec !== undefined && isPhotoRow(next, ctx) !== isPhotoRow(row, ctx)) {
      next.sec = isPhotoRow(next, ctx) ? 1 : 30;
      flash = flash || "sec";
    }
    return flash ? { row: next, flash: flash } : { row: next };
  }

  function rowIssues(r, ctx) {
    var out = [];
    if (!r.days.length) out.push("no days ticked");
    if (r.origin === "drive") {
      if (!r.text.trim()) out.push("no file name");
      if (r.time === null) out.push("a Drive video needs a time");
    } else if (r.sec === null) out.push("no length");
    var lemo = isLemo(r.style);
    if (r.origin === "agent") {
      if (r.style === null) out.push("no editing style");
      else if (!lemo && r.style !== GAMEPLAY) out.push("an Agent row needs a Lemo style or Pure Gameplay");
      if (r.model !== null && !isFilmModel(r.model)) out.push("an Agent row needs a Claude or Gemini model");
    }
    if (r.origin === "create" && lemo && !isFilmModel(r.model)) out.push("Lemo styles need a Claude or Gemini model");
    var second = r.secondaryModel === undefined ? null : r.secondaryModel;
    if (second !== null && isFilmRow(r) && !isFilmModel(second)) out.push("the secondary model must be a Claude or Gemini model");
    if (r.origin === "drive" && lemo) out.push("Drive videos can't use a Lemo style");
    if (r.origin === "drive" && r.style === GAMEPLAY) out.push(CAMPAIGN_ONLY);
    if (lemo) {
      // The catalogue alone decides, as on the server; whether the library is installed only picks the wording (the
      // dropdown's). The server, which can't tell, always says "isn't installed".
      if (!ctx.lemo.length) out.push(ctx.lemoInstalled ? "No Lemo styles found" : "Lemo-Opuscar isn't installed on this computer");
      else if (!ctx.lemo.some(function (l) { return l.key === r.style; })) out.push(r.style + " is no longer in Lemo-Opuscar");
    }
    if (r.origin !== "drive" && (r.model === null || r.model === undefined)) {
      if (ctx.models && ctx.models.some(function (p) { return p.models.length > 0; })) out.push("no model picked");
    }
    if (r.origin !== "drive" && r.model !== null && ctx.models) {
      var known = ctx.models.some(function (p) { return p.models.some(function (m) { return m.id === r.model; }); });
      if (!known) out.push(r.model + " isn't available; pick another model");
    }
    if (r.origin !== "drive" && second !== null && ctx.models) {
      if (!ctx.models.some(function (p) { return p.models.some(function (m) { return m.id === second; }); })) out.push(second + " isn't available; pick another secondary model");
    }
    if (usesVideoModel(r) && r.videoModel !== null && r.videoModel !== undefined && ctx.videoModels) {
      if (!ctx.videoModels.models.some(function (m) { return m.id === r.videoModel; })) out.push(r.videoModel + " isn't available; pick another video model");
    }
    var ps = r.photoStyle === undefined ? null : r.photoStyle;
    if (ps !== null && ctx.photoStyles && !ctx.photoStyles.some(function (p) { return p.id === ps; })) out.push("its Photo Style was deleted; pick another");
    return out;
  }

  /** A value as JSON with every object's keys sorted, so two equal values read the same whatever their key order. */
  function canonical(v) {
    if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
    if (v !== null && typeof v === "object") {
      return "{" + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ":" + canonical(v[k]); }).join(",") + "}";
    }
    return JSON.stringify(v === undefined ? null : v);
  }

  /** Whether two tables hold the same rows in the same order (the window's unsaved changes are none when they do). */
  function sameRows(a, b) { return canonical(a) === canonical(b); }

  /** A row's id as shown: 7 hex digits, or "new" for a row that isn't saved yet (id <= 0). Same as rowIdHex on the server. */
  function hexId(id) { return id > 0 ? id.toString(16).padStart(7, "0") : "new"; }

  /** What stops the table being saved: a row needs a time and a day. The server's texts and order (row by row, time first). */
  function saveProblems(rows) {
    var out = [];
    rows.forEach(function (r, i) {
      var name = "row " + (r.id > 0 ? hexId(r.id) : i + 1);
      if (r.time === null || r.time === undefined) out.push(name + ": needs a post time");
      if (!r.days.length) out.push(name + ": needs at least one day");
    });
    return out;
  }

  /** A row for the + button: a Create row with no time or day yet, and a stand-in id below every id in the table and below `lowest`, the lowest stand-in the campaign ever handed out, so a deleted row's id is never reused while a save is in flight (the server gives the real one on save). */
  function newRow(rows, last, defaultStyle, lowest) {
    return {
      id: Math.min.apply(null, [0, lowest || 0].concat(rows.map(function (r) { return r.id; }))) - 1,
      quantity: 1, hook: { pick: "random" }, angle: { pick: "random" }, cta: { pick: "random" },
      style: last && last.style != null ? last.style : defaultStyle, type: null, time: null, days: [], sec: 30, origin: "create",
      model: last && last.model !== undefined ? last.model : null,
      secondaryModel: last && last.secondaryModel !== undefined ? last.secondaryModel : null,
      videoModel: last && last.videoModel !== undefined ? last.videoModel : null,
      sound: last && last.sound !== undefined ? last.sound : null,
      photoStyle: last && last.photoStyle !== undefined ? last.photoStyle : null, text: "",
    };
  }

  /**
   * Before a save: a positive id the campaign no longer has (Autorun deleted that row meanwhile) becomes a fresh stand-in, so the
   * row is made again instead of refused. Returns the rows and the lowest stand-in handed out so far.
   */
  function reviveGone(rows, saved, lowest) {
    var have = {};
    saved.forEach(function (r) { have[r.id] = true; });
    var low = lowest || 0;
    rows.forEach(function (r) { if (r.id < low) low = r.id; });
    var out = rows.map(function (r) {
      if (r.id > 0 && !have[r.id]) { low -= 1; var n = structuredClone(r); n.id = low; return n; }
      return r;
    });
    return { rows: out, lowest: low };
  }

  root.FreePosterRows = {
    reviveGone: reviveGone,
    newRow: newRow,    hexId: hexId, saveProblems: saveProblems,
    isLemo: isLemo, isPhotoRow: isPhotoRow, isSlideshowRow: isSlideshowRow, showPhotoStyleColumn: showPhotoStyleColumn, photoStyleOptions: photoStyleOptions, isClaudeModel: isClaudeModel, isFilmModel: isFilmModel, claudeConnected: claudeConnected, filmAgentConnected: filmAgentConnected, originOptions: originOptions, showModelColumn: showModelColumn,
    usesVideoModel: usesVideoModel, showVideoModelColumn: showVideoModelColumn, videoModelOptions: videoModelOptions, soundOptions: soundOptions,
    styleGroups: styleGroups, modelOptions: modelOptions, secondaryModelOptions: secondaryModelOptions, applyChange: applyChange, rowIssues: rowIssues, sameRows: sameRows,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
