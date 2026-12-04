import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  CAPABILITY_OVERRIDES_FILE,
  loadCapabilityOverrides,
  mergeCapabilityCatalogs,
} from "../../src/bootstrap/capability-overrides.ts";
import { supportsNativeInput } from "../../src/domain/attachment/capabilities.ts";
import { getAttachmentDeliveryPolicy } from "../../src/domain/attachment/delivery.ts";

describe("capability overrides", () => {
  it("loads per-model modalities from the user config", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-capabilities-"));
    try {
      await writeFile(
        path.join(root, CAPABILITY_OVERRIDES_FILE),
        JSON.stringify({
          models: {
            "model-a": ["text", "image", "pdf"],
            "model-b": ["text", "unknown"],
          },
          providers: {
            "https://gateway.example/v1/": {
              models: { "model-a": ["text"] },
              nativePdfMaxBytes: 1024,
            },
          },
        }),
        "utf8",
      );
      const { models: overrides, providers } = await loadCapabilityOverrides(root);
      assert.deepEqual([...(overrides.get("model-a") ?? [])].sort(), ["image", "pdf", "text"]);
      assert.deepEqual([...(overrides.get("model-b") ?? [])], ["text"]);
      const policy = getAttachmentDeliveryPolicy(
        { protocol: "anthropic_messages", model: "model-a", baseUrl: "https://gateway.example" },
        overrides,
        4096,
        providers,
      );
      assert.equal(policy.nativePdfMaxBytes, 1024);
      assert.equal(
        supportsNativeInput(
          "anthropic_messages",
          "model-a",
          "image",
          overrides,
          policy.providerModels,
        ),
        false,
      );
      assert.equal(supportsNativeInput("anthropic_messages", "model-a", "image", overrides), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lets an override replace the catalog entry", () => {
    const merged = mergeCapabilityCatalogs(
      new Map([["model-a", new Set(["text"] as const)]]),
      new Map([["model-a", new Set(["text", "pdf"] as const)]]),
    );
    assert.deepEqual([...(merged.get("model-a") ?? [])].sort(), ["pdf", "text"]);
  });

  it("returns an empty catalog when the file is absent", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-capabilities-"));
    try {
      assert.equal((await loadCapabilityOverrides(root)).models.size, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
