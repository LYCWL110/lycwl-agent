import { lstat } from "node:fs/promises";
import { MAX_PATH_ATTACHMENT_BYTES } from "../../domain/attachment/limits.js";
import { CheckedFileError, openCheckedFile } from "../files/checked-file.js";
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
export async function checkAttachmentAvailability(workspaceRoot, attachments) {
    const available = [];
    const missing = [];
    const changed = [];
    const unsafe = [];
    for (const attachment of attachments) {
        try {
            if (attachment.kind === "folder") {
                const info = await lstat(attachment.path);
                if (info.isSymbolicLink() || !info.isDirectory()) {
                    unsafe.push(attachment);
                    continue;
                }
                available.push(attachment);
                continue;
            }
            const { handle, info } = await openCheckedFile(workspaceRoot, attachment.path, MAX_PATH_ATTACHMENT_BYTES);
            await handle.close();
            if ((attachment.bytes > 0 && Number(info.size) !== attachment.bytes) ||
                (attachment.modifiedAtMs !== undefined && Number(info.mtimeMs) !== attachment.modifiedAtMs)) {
                changed.push(attachment);
                continue;
            }
            available.push(attachment);
        }
        catch (error) {
            const code = error instanceof CheckedFileError ? error.code : null;
            if (code === "not_found")
                missing.push(attachment);
            else if (code === "file_changed" || code === "file_too_large")
                changed.push(attachment);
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
