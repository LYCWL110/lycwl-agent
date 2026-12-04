import { randomUUID } from "node:crypto";
export const LONG_MESSAGE_LIMIT_BYTES = 1024 * 1024;
/**
 * Very large pasted messages are stored as a readable text attachment instead
 * of being sent as one enormous user turn. The model gets a short placeholder
 * plus the attachment path, and `read_file` can page through the file.
 */
export async function prepareLongMessage(text, upload, sessionId) {
    if (Buffer.byteLength(text, "utf8") <= LONG_MESSAGE_LIMIT_BYTES)
        return { text };
    if (upload === undefined)
        return { text };
    const attachment = await upload({
        name: `message-${randomUUID()}.txt`,
        mediaType: "text/plain",
        base64: Buffer.from(text, "utf8").toString("base64"),
    }, sessionId);
    return {
        text: `[message saved as a text attachment: ${attachment.name}]`,
        attachment,
    };
}
