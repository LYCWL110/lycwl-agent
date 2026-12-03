import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  loadModelsDevCatalog,
  parseModelsDevCatalog,
} from "../../src/adapters/network/models-dev-catalog.ts";

const BODY = JSON.stringify({
  anthropic: {
    models: {
      "claude-sonnet-5": { modalities: { input: ["text", "image/png", "application/pdf"] } },
    },
  },
  deepseek: {
    models: {
      "deepseek-v4.1-flash": { modalities: { input: ["text", "image/jpeg"] } },
    },
  },
});

describe("models.dev catalog", () => {
  it("normalizes model input modalities", () => {
    const catalog = parseModelsDevCatalog(BODY);
    assert.deepEqual([...(catalog.get("claude-sonnet-5") ?? [])].sort(), ["image", "pdf", "text"]);
    assert.deepEqual([...(catalog.get("deepseek-v4.1-flash") ?? [])].sort(), ["image", "text"]);
  });

  it("uses a cached catalog without fetching", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-models-"));
    const cacheFile = path.join(root, "models.json");
    try {
      await writeFile(cacheFile, BODY, "utf8");
      let fetched = 0;
      const catalog = await loadModelsDevCatalog({
        cacheFile,
        fetch: async () => {
          fetched += 1;
          return new Response("{}", { status: 200 });
        },
      });
      assert.equal(fetched, 0);
      assert.equal(catalog.has("claude-sonnet-5"), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a stale cache when refresh fails", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-models-"));
    const cacheFile = path.join(root, "models.json");
    try {
      await writeFile(cacheFile, BODY, "utf8");
      let fetched = 0;
      const catalog = await loadModelsDevCatalog({
        cacheFile,
        maxAgeMs: -1,
        fetch: async () => {
          fetched += 1;
          throw new Error("offline");
        },
      });
      assert.equal(fetched, 1);
      assert.equal(catalog.has("claude-sonnet-5"), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes the fetched catalog to cache", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-models-"));
    const cacheFile = path.join(root, "models.json");
    try {
      const catalog = await loadModelsDevCatalog({
        cacheFile,
        fetch: async () => new Response(BODY, { status: 200 }),
      });
      assert.equal(catalog.has("deepseek-v4.1-flash"), true);
      assert.match(await readFile(cacheFile, "utf8"), /claude-sonnet-5/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
