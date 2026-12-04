import { isNativeImageType } from "../../domain/attachment/attachment.js";
import { createAttachmentDeliveryBudget, } from "../../domain/attachment/delivery.js";
export async function prepareAttachmentMedia(attachments, delivery, readBytes) {
    const images = [];
    const documents = [];
    const budget = createAttachmentDeliveryBudget(delivery);
    for (const attachment of attachments) {
        if (budget.describe(attachment).mode !== "native")
            continue;
        const pdf = attachment.kind === "pdf";
        try {
            const bytes = await readBytes(attachment, attachment.bytes);
            if (bytes.length === 0 || bytes.length > attachment.bytes)
                continue;
            const base64 = bytes.toString("base64");
            if (pdf)
                documents.push({ name: attachment.name, mediaType: "application/pdf", base64 });
            else if (isNativeImageType(attachment.mediaType))
                images.push({ mediaType: attachment.mediaType, base64 });
            budget.add(attachment, bytes.length);
        }
        catch {
            // The submitted path still lets the model decide whether to inspect the file.
        }
    }
    return { images, documents };
}
