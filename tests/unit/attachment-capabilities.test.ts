import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type CapabilityCatalog,
  resolveInputCapability,
  supportsNativeInput,
} from "../../src/domain/attachment/capabilities.ts";

const catalog: CapabilityCatalog = new Map([
  ["deepseek-v4.1-flash", new Set(["text", "image"] as const)],
  ["claude-sonnet-5", new Set(["text", "image", "pdf"] as const)],
  ["gpt-5", new Set(["text", "image", "pdf"] as const)],
]);

describe("attachment capabilities", () => {
  it("returns unknown when the model is not in the catalog", () => {
    assert.equal(
      resolveInputCapability("openai_chat", "unknown-model", "image", catalog),
      "unknown",
    );
    assert.equal(supportsNativeInput("openai_chat", "unknown-model", "image", catalog), false);
  });

  it("does not infer PDF support from image support", () => {
    assert.equal(resolveInputCapability("openai_chat", "gpt-5", "image", catalog), "supported");
    assert.equal(resolveInputCapability("openai_chat", "gpt-5", "pdf", catalog), "unsupported");
    assert.equal(
      resolveInputCapability("openai_responses", "deepseek-v4.1-flash", "pdf", catalog),
      "unsupported",
    );
  });

  it("uses the catalog and protocol together", () => {
    assert.equal(
      resolveInputCapability("anthropic_messages", "claude-sonnet-5", "pdf", catalog),
      "supported",
    );
    assert.equal(resolveInputCapability("openai_responses", "gpt-5", "pdf", catalog), "supported");
  });
});
