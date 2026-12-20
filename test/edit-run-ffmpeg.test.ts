import "./isolated-home.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { runFfmpeg } from "../src/edit/render.ts";

// ffmpeg can repeat an error on every frame of a long render; keeping all of it once grew past V8's
// string limit and crashed the main process ("RangeError: Invalid string length").
test("runFfmpeg keeps only the tail of a flood of stderr in its error", async () => {
  const before = config.ffmpeg;
  config.ffmpeg = process.execPath; // a fake ffmpeg: node running the script below
  const flood = `const line = "x".repeat(1023) + "\\n"; for (let i = 0; i < 8192; i++) process.stderr.write(line);
process.stderr.write("the real error\\n", () => process.exit(1));`;
  try {
    const err = await runFfmpeg(["-e", flood], 0).then(() => null, (e: Error) => e);
    assert.ok(err, "should reject");
    assert.match(err.message, /^edit failed: /);
    assert.match(err.message, /the real error$/);
    assert.ok(err.message.length < 100_000, `message is ${err.message.length} chars`);
  } finally {
    config.ffmpeg = before;
  }
});
