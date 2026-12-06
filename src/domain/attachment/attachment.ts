/**
 * A local file the user attached to a task.
 *
 * The model receives the path, not the bytes. It can inspect the file with the
 * ordinary read tools (read_file for text, read_pdf for PDFs, read_document for
 * Office archives, shell for anything else), which keeps large binaries out of
 * the prompt and lets the same file be read only when it is actually needed.
 */
export type AttachmentKind = "image" | "pdf" | "text" | "binary" | "folder";

export const NATIVE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type NativeImageType = (typeof NATIVE_IMAGE_TYPES)[number];

export function isNativeImageType(mediaType: string): mediaType is NativeImageType {
  return NATIVE_IMAGE_TYPES.some((type) => type === mediaType);
}

export type AttachmentSource = "user" | "upload";
export type AttachmentOwnership = "original" | "managed";

export type Attachment = Readonly<{
  id: string;
  name: string;
  path: string;
  mediaType: string;
  bytes: number;
  kind: AttachmentKind;
  source?: AttachmentSource;
  sessionId?: string;
  createdAt?: string;
  modifiedAtMs?: number;
  ownership?: AttachmentOwnership;
}>;

const TEXT_EXTENSIONS = new Set([
  "c",
  "cc",
  "cfg",
  "conf",
  "cpp",
  "cs",
  "css",
  "csv",
  "go",
  "h",
  "hpp",
  "html",
  "ini",
  "java",
  "js",
  "json",
  "jsonc",
  "jsx",
  "log",
  "md",
  "mdx",
  "py",
  "rb",
  "rs",
  "sh",
  "sql",
  "svg",
  "toml",
  "ts",
  "tsx",
  "txt",
  "xml",
  "yaml",
  "yml",
]);

export function attachmentKindOf(name: string, mediaType: string): AttachmentKind {
  const normalized = mediaType.toLowerCase();
  if (normalized.startsWith("image/")) return "image";
  if (normalized === "application/pdf") return "pdf";
  if (normalized.startsWith("text/")) return "text";
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (TEXT_EXTENSIONS.has(extension)) return "text";
  return "binary";
}

export function mediaTypeOf(name: string, declared?: string | null): string {
  const normalized = (declared ?? "").trim().toLowerCase();
  if (normalized.length > 0) return normalized;
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "webp") return "image/webp";
  if (extension === "gif") return "image/gif";
  if (extension === "pdf") return "application/pdf";
  if (TEXT_EXTENSIONS.has(extension)) return "text/plain";
  return "application/octet-stream";
}

/**
 * Render the attachment paths as a sourced block the model can act on.
 *
 * Paths are JSON-quoted so a newline or quote in a filename cannot break the
 * block or turn into instructions.
 */
export function renderAttachmentBlock(attachments: readonly Attachment[]): string | null {
  if (attachments.length === 0) return null;
  return renderAttachmentPaths(attachments.map((attachment) => attachment.path));
}

/**
 * Remove the generated `[attached files]` block from a user-visible turn.
 *
 * The full input is still what the model receives and what the event log keeps.
 * Presentation strips only a trailing block that contains every recorded path,
 * so a user who typed the same words by hand is left alone.
 */
export function userTextWithoutAttachmentBlock(
  text: string,
  attachments: readonly Pick<Attachment, "path">[],
): string {
  if (attachments.length === 0) return text;
  const marker = "[attached files]\nThese are local paths";
  const index = text.lastIndexOf(marker);
  if (index < 0) return text;
  const suffix = text.slice(index);
  if (!attachments.every((attachment) => suffix.includes(JSON.stringify(attachment.path))))
    return text;
  return text.slice(0, index).replace(/\s+$/u, "");
}

/** Same block for callers that only hold paths, such as the TUI draft. */
export function renderAttachmentPaths(paths: readonly string[]): string | null {
  if (paths.length === 0) return null;
  return [
    "[attached files]",
    "These are local paths, not file contents. Use read_file for text, read_pdf for PDFs, read_document for Office or ZIP files, or shell for other formats when the task needs them.",
    ...paths.map((file) => `- ${JSON.stringify(file)}`),
  ].join("\n");
}
