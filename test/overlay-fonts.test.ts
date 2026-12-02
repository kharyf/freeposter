// Overlay fonts: the shipped ones land in the one folder libass reads, and users can add or remove their own.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dataDir } from "../src/config.ts";
import { addFont, deleteFont, fontsDir, listFonts, MAX_FONT_BYTES, syncShippedFonts, ttfFamily } from "../src/edit/overlays/fonts.ts";

const shipped = join(import.meta.dirname, "..", "assets", "fonts", "overlay");
const FAMILIES: Record<string, string> = {
  "Montserrat-ExtraBold.ttf": "Montserrat",
  "Anton-Regular.ttf": "Anton",
  "BebasNeue-Regular.ttf": "Bebas Neue",
  "Poppins-Bold.ttf": "Poppins",
  "PermanentMarker-Regular.ttf": "Permanent Marker",
  "Pacifico-Regular.ttf": "Pacifico",
};

test("fontsDir alone leaves the shipped fonts in place", () => {
  const dir = fontsDir();
  assert.equal(dir, join(dataDir, "fonts"));
  for (const f of [...Object.keys(FAMILIES), "PlayfairDisplay-Italic.ttf", "PlayfairDisplay-BoldItalic.ttf"]) {
    assert.ok(existsSync(join(dir, f)), f);
  }
});

test("ttfFamily reads every shipped font", () => {
  for (const [file, family] of Object.entries(FAMILIES)) {
    assert.equal(ttfFamily(readFileSync(join(shipped, file))), family, file);
  }
});

test("ttfFamily returns null for garbage", () => {
  assert.equal(ttfFamily(Buffer.from("not a font at all")), null);
  assert.equal(ttfFamily(Buffer.alloc(0)), null);
});

test("syncShippedFonts then listFonts", () => {
  syncShippedFonts();
  const built = listFonts().filter((f) => f.builtIn);
  assert.equal(built.length, 8);
  assert.ok(listFonts().every((f) => f.builtIn || f.file.startsWith("user-")));
});

test("addFont", () => {
  const anton = readFileSync(join(shipped, "Anton-Regular.ttf"));
  const added = addFont("My.ttf", anton);
  assert.ok(typeof added !== "string");
  assert.equal(added.family, "Anton");
  assert.equal(added.builtIn, false);
  assert.match(added.file, /^user-[0-9a-f]{8}-My\.ttf$/);
  assert.ok(listFonts().some((f) => f.file === added.file && !f.builtIn));
  assert.match(String(addFont("notes.txt", anton)), /\.ttf or \.otf/);
  assert.match(String(addFont("Big.ttf", Buffer.alloc(MAX_FONT_BYTES + 1))), /10 MB/);
  assert.match(String(addFont("Bad.ttf", Buffer.from("garbage bytes here"))), /family name/);
  assert.equal(deleteFont(added.file), true);
  assert.ok(!listFonts().some((f) => f.file === added.file));
});

test("deleteFont refuses built-in", () => {
  syncShippedFonts();
  assert.equal(deleteFont("Anton-Regular.ttf"), false);
  assert.ok(existsSync(join(fontsDir(), "Anton-Regular.ttf")));
  assert.equal(deleteFont("../x.ttf"), false);
});

test("ttfFamily survives an odd-length UTF-16 record", () => {
  const anton = Buffer.from(readFileSync(join(shipped, "Anton-Regular.ttf")));
  // Make the platform 3 nameID 1 record's length odd; the family must still decode.
  const tables = anton.readUInt16BE(4);
  let nameOff = 0;
  for (let i = 0; i < tables; i++) if (anton.toString("latin1", 12 + i * 16, 16 + i * 16) === "name") nameOff = anton.readUInt32BE(20 + i * 16);
  const count = anton.readUInt16BE(nameOff + 2);
  for (let i = 0; i < count; i++) {
    const r = nameOff + 6 + i * 12;
    if (anton.readUInt16BE(r) === 3 && anton.readUInt16BE(r + 6) === 1) anton.writeUInt16BE(anton.readUInt16BE(r + 8) + 1, r + 8);
  }
  assert.equal(ttfFamily(anton), "Anton");
});

test("addFont with a very long name returns a FontInfo, not a throw", () => {
  const anton = readFileSync(join(shipped, "Anton-Regular.ttf"));
  const added = addFont(`${"x".repeat(400)}.ttf`, anton);
  assert.ok(typeof added !== "string");
  assert.ok(added.file.length < 120 && added.file.endsWith(".ttf"));
  assert.equal(deleteFont(added.file), true);
});
