import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

const staticRoot = path.resolve(import.meta.dirname, "../../src/web/static");

describe("web settings assets", () => {
  it("keeps the model name and upstream suggestions in one control", async () => {
    const script = await readFile(path.join(staticRoot, "app.js"), "utf8");
    assert.match(script, /const modelSuggestions = el\("div", "model-suggestions"\)/u);
    assert.match(script, /function selectModel\(id\)/u);
    assert.doesNotMatch(script, /modelSelect/u);
    assert.doesNotMatch(script, /datalist/u);
  });

  it("uses the model discovery endpoints", async () => {
    const script = await readFile(path.join(staticRoot, "app.js"), "utf8");
    assert.match(script, /models: "\/api\/models"/u);
    assert.match(script, /model: "\/api\/model"/u);
    assert.match(script, /postJsonResult\(API\.models/u);
    assert.match(script, /postJsonResult\(API\.model,/u);
  });
});
