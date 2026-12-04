import { lstat } from "node:fs/promises";
import type { Attachment } from "../../domain/attachment/attachment.ts";
import { MAX_PATH_ATTACHMENT_BYTES } from "../../domain/attachment/limits.ts";
import type { InternalEvent } from "../../ports/event-log.ts";
import { CheckedFileError, openCheckedFile } from "../files/checked-file.ts";

export type AttachmentAvailability = Readonly<{
  available: readonly Attachment[];
  missing: readonly Attachment[];
  changed: readonly Attachment[];
  unsafe: readonly Attachment[];
}>;

export function attachmentsFromEvents(events: readonly InternalEvent[]): readonly Attachment[] {
  const attachments: Attachment[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (event.payload.kind !== "run_started") continue;
    for (const attachment of event.payload.attachments ?? []) {
      if (seen.has(attachment.path)) continue;
      seen.add(attachment.path);
      attachments.push(attachment);
    }
  }
  return attachments;
}

/** Re-check attachment paths without reading their contents. */
export async function checkAttachmentAvailability(
  workspaceRoot: string,
  attachments: readonly Attachment[],
): Promise<AttachmentAvailability> {
  const available: Attachment[] = [];
  const missing: Attachment[] = [];
  const changed: Attachment[] = [];
  const unsafe: Attachment[] = [];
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
      const { handle, info } = await openCheckedFile(
        workspaceRoot,
        attachment.path,
        MAX_PATH_ATTACHMENT_BYTES,
      );
      await handle.close();
      if (
        (attachment.bytes > 0 && Number(info.size) !== attachment.bytes) ||
        (attachment.modifiedAtMs !== undefined && Number(info.mtimeMs) !== attachment.modifiedAtMs)
      ) {
        changed.push(attachment);
        continue;
      }
      available.push(attachment);
    } catch (error) {
      const code = error instanceof CheckedFileError ? error.code : null;
      if (code === "not_found") missing.push(attachment);
      else if (code === "file_changed" || code === "file_too_large") changed.push(attachment);
      else unsafe.push(attachment);
    }
  }
  return { available, missing, changed, unsafe };
}

export function attachmentAvailabilityWarnings(result: AttachmentAvailability): readonly string[] {
  return [
    ...result.missing.map((attachment) => `attachment missing: ${attachment.path}`),
    ...result.changed.map(
      (attachment) => `attachment changed since it was attached: ${attachment.path}`,
    ),
    ...result.unsafe.map((attachment) => `attachment is no longer a safe file: ${attachment.path}`),
  ];
}
