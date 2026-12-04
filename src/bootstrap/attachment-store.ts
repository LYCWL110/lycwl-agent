import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { type Attachment, attachmentKindOf, mediaTypeOf } from "../domain/attachment/attachment.ts";
import { MAX_PATH_ATTACHMENT_BYTES } from "../domain/attachment/limits.ts";
import {
  CheckedFileError,
  openCheckedFile,
  readCheckedBytes,
  sameFileVersion,
} from "../services/files/checked-file.ts";
import type {
  WebAttachmentService,
  WebAttachmentStreamUpload,
  WebAttachmentUpload,
} from "../web/protocol.ts";

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const DEFAULT_QUOTA_BYTES = 512 * 1024 * 1024;
export const DEFAULT_ATTACHMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ATTACHMENT_STORAGE_DIRECTORY = [".lycwl", "attachments"] as const;

export type AttachmentStoreOptions = Readonly<{
  workspaceRoot: string;
  quotaBytes?: number;
  ttlMs?: number;
  now?: () => number;
}>;

export class AttachmentError extends Error {
  readonly code:
    | "invalid_attachment"
    | "attachment_too_large"
    | "invalid_path"
    | "outside_workspace"
    | "not_found"
    | "not_a_file"
    | "symbolic_link"
    | "unsafe_storage"
    | "not_managed"
    | "attachment_quota_exceeded";

  constructor(code: AttachmentError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export function createAttachmentStore(options: AttachmentStoreOptions): WebAttachmentService {
  const quotaBytes = options.quotaBytes ?? DEFAULT_QUOTA_BYTES;
  const ttlMs = options.ttlMs ?? DEFAULT_ATTACHMENT_TTL_MS;
  const now = options.now ?? Date.now;
  const inspectedFiles = new WeakMap<
    Attachment,
    Awaited<ReturnType<typeof openCheckedFile>>["info"]
  >();
  const managed = new Map<string, Attachment>();

  async function openAttachment(requested: string, allowOutside = false) {
    try {
      return await openCheckedFile(
        options.workspaceRoot,
        requested,
        MAX_PATH_ATTACHMENT_BYTES,
        allowOutside,
      );
    } catch (error) {
      if (!(error instanceof CheckedFileError)) throw error;
      if (error.code === "file_too_large")
        throw new AttachmentError("attachment_too_large", "attachment exceeds 256 MiB");
      if (
        error.code === "outside_workspace" ||
        error.code === "not_found" ||
        error.code === "not_a_file" ||
        error.code === "symbolic_link"
      )
        throw new AttachmentError(error.code, error.message);
      throw new AttachmentError("invalid_path", error.message);
    }
  }

  async function managedAttachment(
    name: string,
    mediaType: string,
    target: string,
    bytes: number,
    sessionId: string,
    source: "user" | "upload",
  ): Promise<Attachment> {
    const { handle, absolutePath, resolvedPath, info } = await openAttachment(target);
    await handle.close();
    if (Number(info.size) !== bytes) throw new CheckedFileError("file_changed");
    const attachment: Attachment = {
      id: randomUUID(),
      name,
      path: absolutePath,
      mediaType,
      bytes,
      kind: attachmentKindOf(name, mediaType),
      source,
      sessionId,
      createdAt: new Date().toISOString(),
      modifiedAtMs: Number(info.mtimeMs),
      ownership: "managed",
    };
    inspectedFiles.set(attachment, info);
    managed.set(resolvedPath, attachment);
    if (managed.size > 4096) {
      const oldest = managed.keys().next().value;
      if (oldest !== undefined) managed.delete(oldest);
    }
    return attachment;
  }

  async function writeManagedStream(
    request: Readonly<{
      name: string;
      mediaType: string;
      stream: AsyncIterable<Uint8Array>;
    }>,
    sessionId: string,
    maxBytes: number,
    source: "user" | "upload",
  ): Promise<Attachment> {
    const name = safeName(request.name);
    const mediaType = mediaTypeOf(name, request.mediaType);
    await pruneManagedAttachments(options.workspaceRoot, ttlMs, now());
    const used = await managedBytes(options.workspaceRoot);
    const remaining = quotaBytes - used;
    if (remaining <= 0)
      throw new AttachmentError("attachment_quota_exceeded", "attachment storage quota exceeded");

    const directory = await ensureSessionDirectory(options.workspaceRoot, sessionId);
    const target = path.join(directory, `${randomUUID()}-${name}`);
    const temporary = `${target}.part`;
    const handle = await open(temporary, "wx", 0o600);
    let total = 0;
    try {
      for await (const chunk of request.stream) {
        total += chunk.byteLength;
        if (total > maxBytes)
          throw new AttachmentError(
            "attachment_too_large",
            `attachment exceeds ${Math.floor(maxBytes / (1024 * 1024))} MiB`,
          );
        if (total > remaining)
          throw new AttachmentError(
            "attachment_quota_exceeded",
            "attachment storage quota exceeded",
          );
        await handle.write(chunk);
      }
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    await handle.close();
    if (total === 0) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw new AttachmentError("invalid_attachment", "attachment data is empty or invalid");
    }
    await rename(temporary, target);
    return managedAttachment(name, mediaType, target, total, sessionId, source);
  }

  return {
    async upload(request: WebAttachmentUpload, sessionId: string): Promise<Attachment> {
      const bytes = decodeBase64(request.base64);
      if (bytes === null || bytes.byteLength === 0)
        throw new AttachmentError("invalid_attachment", "attachment data is empty or invalid");
      if (bytes.byteLength > MAX_UPLOAD_BYTES)
        throw new AttachmentError("attachment_too_large", "attachment exceeds 16 MiB");
      await pruneManagedAttachments(options.workspaceRoot, ttlMs, now());
      const used = await managedBytes(options.workspaceRoot);
      if (used + bytes.byteLength > quotaBytes)
        throw new AttachmentError("attachment_quota_exceeded", "attachment storage quota exceeded");

      const name = safeName(request.name);
      const mediaType = mediaTypeOf(name, request.mediaType);
      const directory = await ensureSessionDirectory(options.workspaceRoot, sessionId);
      const target = path.join(directory, `${randomUUID()}-${name}`);
      await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
      return managedAttachment(name, mediaType, target, bytes.byteLength, sessionId, "upload");
    },

    async uploadStream(request: WebAttachmentStreamUpload, sessionId: string): Promise<Attachment> {
      return writeManagedStream(request, sessionId, MAX_UPLOAD_BYTES, "upload");
    },

    async importCopy(requestedPath: string, sessionId: string): Promise<Attachment> {
      const absolute = path.resolve(expandHome(requestedPath));
      const { handle } = await openAttachment(absolute, true);
      const name = path.basename(absolute);
      const stream = handle.createReadStream({ autoClose: false });
      try {
        return await writeManagedStream(
          { name, mediaType: mediaTypeOf(name), stream },
          sessionId,
          MAX_PATH_ATTACHMENT_BYTES,
          "user",
        );
      } finally {
        stream.destroy();
        await handle.close();
      }
    },

    async fromPath(requestedPath: string, sessionId: string): Promise<Attachment> {
      const { handle, absolutePath, resolvedPath, workspaceRoot, info } =
        await openAttachment(requestedPath);
      await handle.close();
      const managedRoot = path.join(workspaceRoot, ...ATTACHMENT_STORAGE_DIRECTORY);
      const insideStorage = isWithin(managedRoot, resolvedPath);
      if (
        insideStorage &&
        !isWithin(path.join(managedRoot, safeSession(sessionId)), resolvedPath)
      ) {
        throw new AttachmentError("invalid_path", "attachment belongs to a different session");
      }
      const existing = managed.get(resolvedPath);
      if (existing?.sessionId === sessionId) {
        const inspected = inspectedFiles.get(existing);
        if (inspected !== undefined && sameFileVersion(inspected, info)) return existing;
        throw new CheckedFileError("file_changed");
      }
      const name = path.basename(absolutePath);
      const mediaType = mediaTypeOf(name);
      const attachment: Attachment = {
        id: randomUUID(),
        name,
        path: absolutePath,
        mediaType,
        bytes: Number(info.size),
        kind: attachmentKindOf(name, mediaType),
        source: "user",
        sessionId,
        createdAt: new Date().toISOString(),
        modifiedAtMs: Number(info.mtimeMs),
        ownership: insideStorage ? "managed" : "original",
      };
      inspectedFiles.set(attachment, info);
      return attachment;
    },

    async readBytes(attachment, maxBytes) {
      const inspected = inspectedFiles.get(attachment);
      if (inspected === undefined)
        throw new AttachmentError("invalid_path", "attachment was not inspected");
      try {
        const file = await openCheckedFile(options.workspaceRoot, attachment.path, maxBytes);
        try {
          if (!sameFileVersion(inspected, file.info)) throw new CheckedFileError("file_changed");
          return await readCheckedBytes(file);
        } finally {
          await file.handle.close();
        }
      } catch (error) {
        if (error instanceof CheckedFileError && error.code === "file_too_large")
          throw new AttachmentError("attachment_too_large", error.message);
        throw error;
      }
    },
  };
}

/** Remove one system-managed copy. User-owned paths are never deleted. */
export async function removeManagedAttachment(
  workspaceRoot: string,
  attachmentPath: string,
): Promise<void> {
  const workspaceReal = await realpath(workspaceRoot);
  const managedRoot = await realpath(
    path.join(workspaceRoot, ...ATTACHMENT_STORAGE_DIRECTORY),
  ).catch(() => null);
  if (managedRoot === null) return;
  const targetReal = await realpath(attachmentPath).catch(() => null);
  if (targetReal === null) return;
  if (!isWithin(managedRoot, targetReal) || !isWithin(workspaceReal, targetReal))
    throw new AttachmentError("not_managed", "attachment is not a managed copy");
  const info = await lstat(targetReal);
  if (info.isSymbolicLink() || !info.isFile())
    throw new AttachmentError("not_managed", "attachment is not a managed file");
  await rm(targetReal);
}

export async function deleteSessionAttachments(
  workspaceRoot: string,
  sessionId: string,
): Promise<void> {
  const managedRoot = await resolveManagedRoot(workspaceRoot);
  if (managedRoot === null) return;
  const target = path.join(managedRoot, safeSession(sessionId));
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(target);
  } catch {
    return;
  }
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new AttachmentError("unsafe_storage", "attachment session directory is not safe");
  const resolved = await realpath(target);
  if (!isWithin(managedRoot, resolved))
    throw new AttachmentError("unsafe_storage", "attachment session directory escapes storage");
  await rm(resolved, { recursive: true, force: true });
}

export async function pruneManagedAttachments(
  workspaceRoot: string,
  ttlMs: number,
  nowMs: number,
): Promise<void> {
  const managedRoot = await resolveManagedRoot(workspaceRoot);
  if (managedRoot === null) return;
  for (const file of await listManagedFiles(managedRoot)) {
    try {
      const info = await lstat(file);
      if (info.isFile() && nowMs - info.mtimeMs > ttlMs) await rm(file, { force: true });
    } catch {
      // A concurrent cleanup may already have removed it.
    }
  }
}

export async function managedBytes(workspaceRoot: string): Promise<number> {
  const managedRoot = await resolveManagedRoot(workspaceRoot);
  if (managedRoot === null) return 0;
  let total = 0;
  for (const file of await listManagedFiles(managedRoot)) {
    try {
      const info = await lstat(file);
      if (info.isFile()) total += info.size;
    } catch {
      // Ignore files removed during the scan.
    }
  }
  return total;
}

async function resolveManagedRoot(workspaceRoot: string): Promise<string | null> {
  const workspaceReal = await realpath(workspaceRoot);
  let current = workspaceReal;
  for (const segment of ATTACHMENT_STORAGE_DIRECTORY) {
    current = path.join(current, segment);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch {
      return null;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    const resolved = await realpath(current);
    if (!isWithin(workspaceReal, resolved)) return null;
    current = resolved;
  }
  return current;
}

async function listManagedFiles(root: string): Promise<readonly string[]> {
  const files: string[] = [];
  async function visit(directory: string): Promise<void> {
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) await visit(full);
        else if (entry.isFile()) files.push(full);
      }
    } catch {
      // A missing or unreadable directory contributes no managed files.
    }
  }
  await visit(root);
  return files;
}

async function ensureSessionDirectory(workspaceRoot: string, sessionId: string): Promise<string> {
  const workspaceReal = await realpath(workspaceRoot);
  let current = workspaceReal;
  for (const segment of [...ATTACHMENT_STORAGE_DIRECTORY, safeSession(sessionId)]) {
    current = path.join(current, segment);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : null;
      if (code !== "ENOENT")
        throw new AttachmentError("unsafe_storage", "attachment directory could not be inspected");
      await mkdir(current, { mode: 0o700 });
      info = await lstat(current);
    }
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new AttachmentError("unsafe_storage", "attachment directory must be a real directory");
    const resolved = await realpath(current);
    if (!isWithin(workspaceReal, resolved))
      throw new AttachmentError("unsafe_storage", "attachment directory escapes the workspace");
  }
  return current;
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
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

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\"))
    return path.join(homedir(), value.slice(2));
  return value;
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
