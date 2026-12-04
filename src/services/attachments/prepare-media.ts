import { type Attachment, isNativeImageType } from "../../domain/attachment/attachment.ts";
import { resolveAttachmentDelivery } from "../../domain/attachment/delivery.ts";
import { NATIVE_IMAGE_MAX_BYTES } from "../../domain/attachment/limits.ts";
import type { ProviderDocument, ProviderImage } from "../../ports/model-provider.ts";

type DeliveryInput = Omit<Parameters<typeof resolveAttachmentDelivery>[0], "attachment">;

export async function prepareAttachmentMedia(
  attachments: readonly Attachment[],
  delivery: DeliveryInput,
  readBytes: (attachment: Attachment, maxBytes: number) => Promise<Buffer>,
): Promise<{ images: ProviderImage[]; documents: ProviderDocument[] }> {
  const images: ProviderImage[] = [];
  const documents: ProviderDocument[] = [];
  let remainingBytes = Math.max(16 * 1024 * 1024, delivery.nativePdfMaxBytes);
  for (const attachment of attachments) {
    if (resolveAttachmentDelivery({ ...delivery, attachment }).mode !== "native") continue;
    const pdf = attachment.kind === "pdf";
    const maxBytes = Math.min(
      remainingBytes,
      pdf ? delivery.nativePdfMaxBytes : NATIVE_IMAGE_MAX_BYTES,
    );
    if (maxBytes === 0 || attachment.bytes > maxBytes || (!pdf && images.length >= 6)) continue;
    try {
      const bytes = await readBytes(attachment, maxBytes);
      if (bytes.length === 0) continue;
      const base64 = bytes.toString("base64");
      if (pdf) documents.push({ name: attachment.name, mediaType: "application/pdf", base64 });
      else if (isNativeImageType(attachment.mediaType))
        images.push({ mediaType: attachment.mediaType, base64 });
      remainingBytes -= bytes.length;
    } catch {
      // The submitted path still lets the model decide whether to inspect the file.
    }
  }
  return { images, documents };
}
