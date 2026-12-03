import { randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { type Attachment, attachmentKindOf, mediaTypeOf } from "../domain/attachment/attachment.ts";
import {
  classifySensitiveRead,
  resolveWorkspacePath,
} from "../services/permission/workspace-path.ts";
import type { WebAttachmentService, WebAttachmentUpload } from "../web/protocol.ts";

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_PATH_ATTACHMENT_BYTES = 256 * 1024 * 1024;

export class AttachmentError extends Error {
  readonly code:
    | "invalid_attachment"
    | "attachment_too_large"
    | "invalid_path"
    | "outside_workspace"
    | "not_found"
    | "not_a_file"
    | "symbolic_link";

  constructor(code: AttachmentError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export function createAttachmentStore(options: { workspaceRoot: string }): WebAttachmentService {
  const root = path.join(options.workspaceRoot, ".lycwl", "attachments");

  return {
    async upload(request: WebAttachmentUpload, sessionId: string): Promise<Attachment> {
      const bytes = decodeBase64(request.base64);
      if (bytes === null || bytes.byteLength === 0)
        throw new AttachmentError("invalid_attachment", "attachment data is empty or invalid");
      if (bytes.byteLength > MAX_UPLOAD_BYTES)
        throw new AttachmentError("attachment_too_large", "attachment exceeds 16 MiB");

      const name = safeName(request.name);
      const mediaType = mediaTypeOf(name, request.mediaType);
      const directory = path.join(root, safeSession(sessionId));
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const target = path.join(directory, `${randomUUID()}-${name}`);
      await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
      return {
        id: randomUUID(),
        name,
        path: target,
        mediaType,
        bytes: bytes.byteLength,
        kind: attachmentKindOf(name, mediaType),
      };
    },

    async fromPath(requestedPath: string, _sessionId: string): Promise<Attachment> {
      const resolved = resolveWorkspacePath(options.workspaceRoot, requestedPath);
      if (!resolved.ok) throw new AttachmentError("invalid_path", "attachment path is invalid");
      if (!resolved.value.withinWorkspace)
        throw new AttachmentError("outside_workspace", "attachment path is outside the workspace");
      if (
        classifySensitiveRead({
          absolutePath: resolved.value.absolutePath,
          isDirectory: false,
        }) !== null
      )
        throw new AttachmentError("invalid_path", "sensitive paths cannot be attachments");
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(resolved.value.absolutePath);
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error ? error.code : null;
        if (code === "ENOENT")
          throw new AttachmentError("not_found", "attachment path does not exist");
        throw new AttachmentError("invalid_path", "attachment path could not be inspected");
      }
      if (info.isSymbolicLink())
        throw new AttachmentError("symbolic_link", "symbolic links cannot be attachments");
      if (!info.isFile()) throw new AttachmentError("not_a_file", "attachment path is not a file");
      if (info.size > MAX_PATH_ATTACHMENT_BYTES)
        throw new AttachmentError("attachment_too_large", "attachment exceeds 256 MiB");
      const name = path.basename(resolved.value.absolutePath);
      const mediaType = mediaTypeOf(name);
      return {
        id: randomUUID(),
        name,
        path: resolved.value.absolutePath,
        mediaType,
        bytes: info.size,
        kind: attachmentKindOf(name, mediaType),
      };
    },
  };
}

function decodeBase64(value: string): Buffer | null {
  const raw = value.includes(",") ? value.slice(value.indexOf(",") + 1) : value;
  if (raw.length === 0) return null;
  try {
    const decoded = Buffer.from(raw, "base64");
    return decoded.byteLength > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function safeSession(value: string): string {
  return /^[A-Za-z0-9-]+$/.test(value) ? value : "session";
}

function safeName(value: string): string {
  const base = path.basename(value.trim()) || "attachment";
  const cleaned = stripControlCharacters(base).replace(/[\\/]/g, "_").slice(0, 120).trim();
  return cleaned.length === 0 ? "attachment" : cleaned;
}

function stripControlCharacters(value: string): string {
  let output = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || codePoint < 0x20 || codePoint === 0x7f) continue;
    output += character;
  }
  return output;
}
