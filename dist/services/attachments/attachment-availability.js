import { lstat } from "node:fs/promises";
export function attachmentsFromEvents(events) {
    const attachments = [];
    const seen = new Set();
    for (const event of events) {
        if (event.payload.kind !== "run_started")
            continue;
        for (const attachment of event.payload.attachments ?? []) {
            if (seen.has(attachment.path))
                continue;
            seen.add(attachment.path);
            attachments.push(attachment);
        }
    }
    return attachments;
}
/** Re-check attachment paths without reading their contents. */
export async function checkAttachmentAvailability(attachments) {
    const available = [];
    const missing = [];
    const changed = [];
    const unsafe = [];
    for (const attachment of attachments) {
        try {
            const info = await lstat(attachment.path);
            if (info.isSymbolicLink() || !info.isFile()) {
                unsafe.push(attachment);
                continue;
            }
            if (attachment.bytes > 0 && info.size !== attachment.bytes) {
                changed.push(attachment);
                continue;
            }
            available.push(attachment);
        }
        catch (error) {
            const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
            if (code === "ENOENT")
                missing.push(attachment);
            else
                unsafe.push(attachment);
        }
    }
    return { available, missing, changed, unsafe };
}
export function attachmentAvailabilityWarnings(result) {
    return [
        ...result.missing.map((attachment) => `attachment missing: ${attachment.path}`),
        ...result.changed.map((attachment) => `attachment changed since it was attached: ${attachment.path}`),
        ...result.unsafe.map((attachment) => `attachment is no longer a safe file: ${attachment.path}`),
    ];
}
