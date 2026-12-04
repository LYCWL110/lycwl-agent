import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Attachment } from "../../src/domain/attachment/attachment.ts";
import type { CapabilityCatalog, InputModality } from "../../src/domain/attachment/capabilities.ts";
import {
  getAttachmentDeliveryPolicy,
  planAttachmentDelivery,
  resolveAttachmentDelivery,
} from "../../src/domain/attachment/delivery.ts";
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
  it("uses the same image count and batch budget for planning and preparing a send", async () => {
    const policy = {
      protocol: "anthropic_messages" as const,
      model: "vision-model",
      catalog,
      nativePdfMaxBytes: 1024,
    };
    const images = Array.from({ length: 7 }, (_, index) =>
      attachment({ kind: "image", mediaType: "image/png", bytes: 1, id: String(index) }),
    );
    const read = async (file: Attachment) => Buffer.from(file.id);
    assert.deepEqual(planAttachmentDelivery(images, policy).at(-1), {
      mode: "path",
      reason: "image_count",
    });
    assert.deepEqual(
      (await prepareAttachmentMedia(images, policy, read)).images.map((image) => image.base64),
      ["MA==", "MQ==", "Mg==", "Mw==", "NA==", "NQ=="],
    );
    assert.equal(planAttachmentDelivery(images.slice(1), policy).at(-1)?.mode, "native");
    const afterUnreadable = await prepareAttachmentMedia(images, policy, async (file) => {
      if (file === images[0]) throw new Error("file changed");
      return read(file);
    });
    assert.deepEqual(
      afterUnreadable.images.map((image) => image.base64),
      ["MQ==", "Mg==", "Mw==", "NA==", "NQ==", "Ng=="],
    );

    const batch = images.slice(0, 3).map((file) => ({ ...file, bytes: NATIVE_IMAGE_MAX_BYTES }));
    assert.deepEqual(planAttachmentDelivery(batch, policy).at(-1), {
      mode: "path",
      reason: "batch_bytes",
    });
    assert.deepEqual(
      (await prepareAttachmentMedia(batch, policy, async (file) => Buffer.alloc(file.bytes))).images
        .length,
      2,
    );
    assert.equal(planAttachmentDelivery(batch.slice(1), policy).at(-1)?.mode, "native");
  });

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

  it("lets the user override an unknown model for images and PDFs", () => {
    const base = {
      protocol: "anthropic_messages" as const,
      model: "unknown-model",
      catalog,
      nativePdfMaxBytes: 1024,
    };
    assert.deepEqual(
      resolveAttachmentDelivery({
        ...base,
        attachment: attachment({ kind: "image", mediaType: "image/png" }),
        imageInput: "supported",
      }),
      { mode: "native", reason: "supported" },
    );
    assert.deepEqual(
      resolveAttachmentDelivery({
        ...base,
        attachment: attachment({ kind: "pdf", mediaType: "application/pdf" }),
        pdfInput: "supported",
      }),
      { mode: "native", reason: "supported" },
    );
    assert.deepEqual(
      resolveAttachmentDelivery({
        ...base,
        attachment: attachment({ kind: "image", mediaType: "image/png" }),
        imageInput: "unsupported",
      }),
      { mode: "path", reason: "unsupported" },
    );
  });

  it("prepares native media for an override before the send", async () => {
    const media = await prepareAttachmentMedia(
      [
        attachment({ kind: "image", mediaType: "image/png", bytes: 3 }),
        attachment({ kind: "pdf", mediaType: "application/pdf", name: "report.pdf", bytes: 3 }),
      ],
      {
        protocol: "anthropic_messages",
        model: "unknown-model",
        catalog: new Map(),
        imageInput: "supported",
        pdfInput: "supported",
        nativePdfMaxBytes: 1024,
      },
      async () => Buffer.from("abc"),
    );
    assert.deepEqual(media.images, [{ mediaType: "image/png", base64: "YWJj" }]);
    assert.deepEqual(media.documents, [
      { name: "report.pdf", mediaType: "application/pdf", base64: "YWJj" },
    ]);
  });

  it("does not let an override bypass the protocol boundary or size limit", () => {
    assert.deepEqual(
      resolveAttachmentDelivery({
        attachment: attachment({ kind: "pdf", mediaType: "application/pdf" }),
        protocol: "openai_chat",
        model: "unknown-model",
        catalog,
        pdfInput: "supported",
        nativePdfMaxBytes: 1024,
      }),
      { mode: "path", reason: "unsupported" },
    );
    assert.deepEqual(
      resolveAttachmentDelivery({
        attachment: attachment({ kind: "pdf", mediaType: "application/pdf", bytes: 2048 }),
        protocol: "openai_responses",
        model: "unknown-model",
        catalog,
        pdfInput: "supported",
        nativePdfMaxBytes: 1024,
      }),
      { mode: "path", reason: "too_large" },
    );
  });

  it("carries configured overrides into the shared delivery policy", () => {
    const policy = getAttachmentDeliveryPolicy(
      {
        protocol: "openai_responses",
        model: "unknown-model",
        baseUrl: "https://example.test/v1",
        imageInput: "supported",
        pdfInput: "unsupported",
      },
      catalog,
      1024,
    );
    assert.equal(policy.imageInput, "supported");
    assert.equal(policy.pdfInput, "unsupported");
    assert.deepEqual(
      resolveAttachmentDelivery({
        ...policy,
        attachment: attachment({ kind: "image", mediaType: "image/png" }),
      }),
      { mode: "native", reason: "supported" },
    );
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
