import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  modelInputModalities,
  supportsNativeInput,
} from "../../src/domain/attachment/capabilities.ts";

describe("attachment capabilities", () => {
  it("uses conservative protocol defaults for unknown models", () => {
    assert.deepEqual(modelInputModalities("openai_chat", "unknown-model"), ["text"]);
    assert.deepEqual(modelInputModalities("anthropic_messages", "unknown-model"), ["text"]);
  });

  it("does not infer PDF support from image support", () => {
    assert.equal(supportsNativeInput("openai_chat", "gpt-4.1", "image"), true);
    assert.equal(supportsNativeInput("openai_chat", "gpt-4.1", "pdf"), false);
    assert.equal(supportsNativeInput("openai_responses", "gpt-4.1", "pdf"), false);
    assert.equal(supportsNativeInput("anthropic_messages", "claude-sonnet-5", "pdf"), true);
    assert.equal(supportsNativeInput("openai_responses", "gpt-5", "pdf"), true);
  });

  it("keeps the current model image-only", () => {
    assert.equal(supportsNativeInput("openai_responses", "deepseek-v4.1-flash", "image"), true);
    assert.equal(supportsNativeInput("openai_responses", "deepseek-v4.1-flash", "pdf"), false);
  });
});
