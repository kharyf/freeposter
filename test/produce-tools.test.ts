import "./isolated-home.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { findBlender, findWanGP, wangpDefaultModel, wangpImageEditModel, wangpModels, wangpPython } from "../src/produce/tools.ts";
import { tmp } from "./helpers.ts";

test("findBlender picks the newest installed version", () => {
  const pf = tmp();
  for (const v of ["Blender 2.92", "Blender 4.2", "Blender 3.6"]) {
    mkdirSync(join(pf, "Blender Foundation", v), { recursive: true });
    writeFileSync(join(pf, "Blender Foundation", v, "blender.exe"), "");
  }
  assert.equal(findBlender(pf), join(pf, "Blender Foundation", "Blender 4.2", "blender.exe"));
  assert.equal(findBlender(tmp()), "blender");
});

test("findWanGP returns the first folder holding wgp.py, and reads its python and last model", () => {
  const empty = tmp();
  const wan = tmp();
  writeFileSync(join(wan, "wgp.py"), "");
  assert.equal(findWanGP([empty, wan]), wan);
  assert.equal(findWanGP([empty]), "");
  assert.equal(wangpPython(wan), "python");
  mkdirSync(join(wan, "env_venv", "Scripts"), { recursive: true });
  writeFileSync(join(wan, "env_venv", "Scripts", "python.exe"), "");
  assert.equal(wangpPython(wan), join(wan, "env_venv", "Scripts", "python.exe"));
  assert.equal(wangpDefaultModel(wan), "");
  writeFileSync(join(wan, "wgp_config.json"), JSON.stringify({ last_model_type: "ltx2_25_22B_distilled" }));
  assert.equal(wangpDefaultModel(wan), "ltx2_25_22B_distilled");
});

test("production settings default to safe values", () => {
  assert.equal("agentApproval" in config.produce, false, "agents can't be allowed to approve");
  assert.equal(config.produce.cpuLane, 2);
  assert.equal(config.produce.wangpTimeoutMin, 30);
  assert.equal(config.produce.shotRetentionDays, 14);
  assert.equal(config.produce.webhookUrl, "");
});

/** A WanGP folder holding just the model definitions given, as defaults/<id>.json. */
function wangp(defs: Record<string, Record<string, unknown>>) {
  const dir = tmp();
  writeFileSync(join(dir, "wgp.py"), "");
  mkdirSync(join(dir, "defaults"));
  for (const [id, model] of Object.entries(defs)) writeFileSync(join(dir, "defaults", `${id}.json`), JSON.stringify({ model }));
  return dir;
}

test("wangpModels groups image-edit models", () => {
  const dir = wangp({
    qwen_image_edit_plus2_20B: { name: "Qwen Image Edit Plus (2511) 20B", architecture: "qwen_image_edit_plus2_20B" },
    flux_dev_kontext: { name: "Flux Kontext", architecture: "flux_dev_kontext" },
    flux: { name: "Flux 1 Dev", architecture: "flux" },
    t2v: { name: "Wan2.1 Text2video 14B", architecture: "t2v" },
    lucy_edit: { name: "Lucy Edit", architecture: "lucy_edit" },
  });
  const groups = wangpModels(dir);
  assert.deepEqual(groups["image-edit"], ["flux_dev_kontext", "qwen_image_edit_plus2_20B"]);
  assert.equal(Object.values(groups).some((ids) => ids.includes("flux")), false, "a plain image model is in no group");
  assert.deepEqual(groups.video, ["lucy_edit", "t2v"], "video editors stay video");
});

test("wangpImageEditModel: the setting, else qwen_image_edit_plus2_20B when the install has it, else blank", () => {
  const saved = { ...config.produce };
  try {
    config.produce.wangpImageEditModel = "";
    config.produce.wangpDir = wangp({ qwen_image_edit_plus2_20B: { architecture: "qwen_image_edit_plus2_20B" } });
    assert.equal(wangpImageEditModel(), "qwen_image_edit_plus2_20B");
    const fine = wangp({});
    mkdirSync(join(fine, "finetunes"));
    writeFileSync(join(fine, "finetunes", "qwen_image_edit_plus2_20B.json"), JSON.stringify({ model: { architecture: "qwen_image_edit_plus2_20B" } }));
    config.produce.wangpDir = fine;
    assert.equal(wangpImageEditModel(), "qwen_image_edit_plus2_20B");
    config.produce.wangpDir = wangp({ flux_dev_kontext: { architecture: "flux_dev_kontext" } });
    assert.equal(wangpImageEditModel(), "");
    config.produce.wangpImageEditModel = "flux_dev_kontext";
    assert.equal(wangpImageEditModel(), "flux_dev_kontext");
  } finally {
    Object.assign(config.produce, saved);
  }
});
