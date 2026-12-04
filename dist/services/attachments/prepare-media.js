import { isNativeImageType } from "../../domain/attachment/attachment.js";
import { resolveAttachmentDelivery } from "../../domain/attachment/delivery.js";
import { NATIVE_IMAGE_MAX_BYTES } from "../../domain/attachment/limits.js";
export async function prepareAttachmentMedia(attachments, delivery, readBytes) {
    const images = [];
    const documents = [];
    let remainingBytes = Math.max(16 * 1024 * 1024, delivery.nativePdfMaxBytes);
    for (const attachment of attachments) {
        if (resolveAttachmentDelivery({ ...delivery, attachment }).mode !== "native")
            continue;
        const pdf = attachment.kind === "pdf";
        const maxBytes = Math.min(remainingBytes, pdf ? delivery.nativePdfMaxBytes : NATIVE_IMAGE_MAX_BYTES);
        if (maxBytes === 0 || attachment.bytes > maxBytes || (!pdf && images.length >= 6))
            continue;
        try {
            const bytes = await readBytes(attachment, maxBytes);
            if (bytes.length === 0)
                continue;
            const base64 = bytes.toString("base64");
            if (pdf)
                documents.push({ name: attachment.name, mediaType: "application/pdf", base64 });
            else if (isNativeImageType(attachment.mediaType))
                images.push({ mediaType: attachment.mediaType, base64 });
            remainingBytes -= bytes.length;
        }
        catch {
            // The submitted path still lets the model decide whether to inspect the file.
        }
    }
    return { images, documents };
}
