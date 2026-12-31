import "./isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmp } from "./helpers.ts";

const url = (path: string) => JSON.stringify(pathToFileURL(resolve(path)).href);

/** Runs `body` as a test file of a run of its own, whose temp folder is `temp`, as `npm test` does. */
function run(temp: string, body: string) {
  const file = join(tmp(), "inner.test.ts");
  writeFileSync(file, `import { test } from "node:test"; import { writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { newStore, tmp } from ${url("test/helpers.ts")};\n${body}`);
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  delete env.NODE_TEST_CONTEXT; // or the inner run would report to this one
  return spawnSync(process.execPath, ["--import", "./test/isolated-home.ts", "--test", file], { env, encoding: "utf8" });
}

test("a test run leaves nothing in the temp folder, even with a database still open", () => {
  const temp = tmp();
  const r = run(temp, `test("leaves files", () => {
    newStore();
    writeFileSync(join(tmp(), "a.txt"), "a");
    writeFileSync(join(tmpdir(), "stray.txt"), "written straight to the temp folder, as the app does");
  });`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /pass 1/);
  assert.deepEqual(readdirSync(temp), []);
});

test("a failing run still fails, and cleans up too", () => {
  const temp = tmp();
  const r = run(temp, `test("fails", () => { newStore(); throw new Error("no"); });`);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(readdirSync(temp), []);
});

test("a killed run's files go on the next run; a live run's and other programs' stay", () => {
  const temp = tmp();
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  const live = `freeposter-tests-${process.pid}-live`;
  for (const name of [`freeposter-tests-${dead}-dead`, live, "someone-else"]) mkdirSync(join(temp, name));
  const r = run(temp, `test("passes", () => {});`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(readdirSync(temp).sort(), [live, "someone-else"].sort());
});
