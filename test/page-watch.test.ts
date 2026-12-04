import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { watchPage } from "../src/page-watch.ts";

class FakePage extends EventEmitter {
  destroyed = false;
  reloads = 0;
  crashes = 0;
  isDestroyed() { return this.destroyed; }
  reload() { this.reloads++; }
  forcefullyCrashRenderer() { this.crashes++; }
  die(reason = "crashed", exitCode = -1073741819) { this.emit("render-process-gone", {}, { reason, exitCode }); }
}

function watched() {
  const page = new FakePage();
  const logs: string[] = [];
  watchPage(page, (m) => logs.push(m));
  return { page, logs };
}

test("a dead page process is logged with its reason and the page reloads", () => {
  const { page, logs } = watched();
  page.die("oom", -536870904);
  assert.equal(page.reloads, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /oom/);
  assert.match(logs[0], /-536870904/);
});

test("a destroyed window is not reloaded", () => {
  const { page } = watched();
  page.destroyed = true;
  page.die();
  assert.equal(page.reloads, 0);
});

test("a page that keeps crashing stops being reloaded after 3 tries in a minute, then recovers later", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { page, logs } = watched();
  for (let i = 0; i < 5; i++) page.die();
  assert.equal(page.reloads, 3);
  assert.match(logs.at(-1)!, /keeps crashing/);
  t.mock.timers.tick(61_000);
  page.die();
  assert.equal(page.reloads, 4);
});

test("a page unresponsive for 30 s is crashed so it reloads; responding again cancels that", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { page, logs } = watched();
  page.emit("unresponsive");
  t.mock.timers.tick(29_000);
  page.emit("responsive");
  t.mock.timers.tick(5_000);
  assert.equal(page.crashes, 0);
  assert.ok(logs.some((m) => /not responding/.test(m)));
  assert.ok(logs.some((m) => /responding again/.test(m)));

  page.emit("unresponsive");
  t.mock.timers.tick(30_000);
  assert.equal(page.crashes, 1);
});
