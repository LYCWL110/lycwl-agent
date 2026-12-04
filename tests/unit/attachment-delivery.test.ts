import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Attachment } from "../../src/domain/attachment/attachment.ts";
import type { CapabilityCatalog, InputModality } from "../../src/domain/attachment/capabilities.ts";
import { resolveAttachmentDelivery } from "../../src/domain/attachment/delivery.ts";
import { NATIVE_IMAGE_MAX_BYTES } from "../../src/domain/attachment/limits.ts";
import { prepareAttachmentMedia } from "../../src/services/attachments/prepare-media.ts";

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
  it("reads only supported media within limits and returns no inline bytes for an unreadable file", async () => {
    const png = attachment({ kind: "image", mediaType: "image/png", path: "/workspace/a.png" });
    const pdf = attachment({ kind: "pdf", mediaType: "application/pdf", name: "report.pdf" });
    const unreadable = { ...png, path: "/workspace/changed.png" };
    const reads: string[] = [];
    const media = await prepareAttachmentMedia(
      [
        png,
        pdf,
        { ...png, bytes: NATIVE_IMAGE_MAX_BYTES + 1 },
        { ...png, mediaType: "image/svg+xml" },
        unreadable,
      ],
      {
        protocol: "anthropic_messages",
        model: "vision-pdf",
        catalog: new Map([["vision-pdf", new Set(["image", "pdf"] as const)]]),
        nativePdfMaxBytes: 1024,
      },
      async (file) => {
        reads.push(file.path);
        if (file === unreadable) throw new Error("file changed");
        return Buffer.from("media");
      },
    );
    assert.deepEqual(reads, [png.path, pdf.path, unreadable.path]);
    assert.deepEqual(media, {
      images: [{ mediaType: "image/png", base64: "bWVkaWE=" }],
      documents: [{ name: "report.pdf", mediaType: "application/pdf", base64: "bWVkaWE=" }],
    });
  });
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
