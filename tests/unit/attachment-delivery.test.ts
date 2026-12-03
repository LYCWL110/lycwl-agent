import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Attachment } from "../../src/domain/attachment/attachment.ts";
import type { CapabilityCatalog, InputModality } from "../../src/domain/attachment/capabilities.ts";
import { resolveAttachmentDelivery } from "../../src/domain/attachment/delivery.ts";

function attachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "attachment-1",
    name: "file.bin",
    path: "/workspace/file.bin",
    mediaType: "application/octet-stream",
    bytes: 10,
    kind: "binary",
    ...overrides,
  };
}

const catalog: CapabilityCatalog = new Map([
  ["vision-model", new Set<InputModality>(["text", "image"])],
  ["pdf-model", new Set<InputModality>(["text", "pdf"])],
]);

describe("attachment delivery", () => {
  it("sends an image natively when the exact model declares it", () => {
    const delivery = resolveAttachmentDelivery({
      attachment: attachment({ kind: "image", mediaType: "image/png" }),
      protocol: "anthropic_messages",
      model: "vision-model",
      catalog,
      nativePdfMaxBytes: 1024,
    });
    assert.deepEqual(delivery, { mode: "native", reason: "supported" });
  });

  it("falls back to the path for an unknown or unsupported model", () => {
    const base = {
      attachment: attachment({ kind: "image", mediaType: "image/png" }),
      protocol: "anthropic_messages" as const,
      nativePdfMaxBytes: 1024,
    };
    assert.deepEqual(resolveAttachmentDelivery({ ...base, model: "other", catalog }), {
      mode: "path",
      reason: "unknown",
    });
    assert.deepEqual(resolveAttachmentDelivery({ ...base, model: "pdf-model", catalog }), {
      mode: "path",
      reason: "unsupported",
    });
  });

  it("keeps a PDF on the path when it exceeds the native limit", () => {
    const delivery = resolveAttachmentDelivery({
      attachment: attachment({ kind: "pdf", mediaType: "application/pdf", bytes: 2048 }),
      protocol: "openai_responses",
      model: "pdf-model",
      catalog,
      nativePdfMaxBytes: 1024,
    });
    assert.deepEqual(delivery, { mode: "path", reason: "too_large" });
  });

  it("never sends text or binary natively and reports an unconfigured model", () => {
    assert.deepEqual(
      resolveAttachmentDelivery({
        attachment: attachment({ kind: "text", mediaType: "text/plain" }),
        protocol: "openai_chat",
        model: "vision-model",
        catalog,
        nativePdfMaxBytes: 1024,
      }),
      { mode: "path", reason: "unsupported" },
    );
    assert.deepEqual(
      resolveAttachmentDelivery({
        attachment: attachment({ kind: "image", mediaType: "image/png" }),
        protocol: null,
        model: null,
        catalog,
        nativePdfMaxBytes: 1024,
      }),
      { mode: "path", reason: "unconfigured" },
    );
  });
});
