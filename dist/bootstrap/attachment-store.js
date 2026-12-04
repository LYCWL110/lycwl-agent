import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { attachmentKindOf, mediaTypeOf } from "../domain/attachment/attachment.js";
import { MAX_PATH_ATTACHMENT_BYTES } from "../domain/attachment/limits.js";
import { CheckedFileError, openCheckedFile, readCheckedBytes, sameFileVersion, } from "../services/files/checked-file.js";
import { classifySensitiveRead, resolveWorkspacePath, } from "../services/permission/workspace-path.js";
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_CHUNK_BYTES = 512 * 1024;
const MAX_OPEN_UPLOADS = 4;
const UPLOAD_IDLE_MS = 60_000;
const DEFAULT_QUOTA_BYTES = 512 * 1024 * 1024;
const MAX_TRACKED_DRAFT_REFS = 4096;
export const DEFAULT_ATTACHMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ATTACHMENT_STORAGE_DIRECTORY = [".lycwl", "attachments"];
export class AttachmentError extends Error {
    code;
    /** Bytes already received, for a resumable upload rejection. */
    received;
    constructor(code, message, received) {
        super(message);
        this.code = code;
        if (received !== undefined)
            this.received = received;
    }
}
export function createAttachmentStore(options) {
    const quotaBytes = options.quotaBytes ?? DEFAULT_QUOTA_BYTES;
    const ttlMs = options.ttlMs ?? DEFAULT_ATTACHMENT_TTL_MS;
    const now = options.now ?? Date.now;
    const inspectedFiles = new WeakMap();
    const managed = new Map();
    const createdHere = new WeakSet();
    const retained = new WeakSet();
    const discarding = new WeakSet();
    const pending = new WeakMap();
    const released = new WeakSet();
    const draftRefs = new Map();
    const refsByFile = new WeakMap();
    const chunkUploads = new Map();
    async function openAttachment(requested, allowOutside = false) {
        try {
            return await openCheckedFile(options.workspaceRoot, requested, MAX_PATH_ATTACHMENT_BYTES, allowOutside);
        }
        catch (error) {
            if (!(error instanceof CheckedFileError))
                throw error;
            if (error.code === "file_too_large")
                throw new AttachmentError("attachment_too_large", "attachment exceeds 256 MiB");
            if (error.code === "outside_workspace" ||
                error.code === "not_found" ||
                error.code === "not_a_file" ||
                error.code === "symbolic_link")
                throw new AttachmentError(error.code, error.message);
            throw new AttachmentError("invalid_path", error.message);
        }
    }
    async function managedAttachment(name, mediaType, target, bytes, sessionId, source) {
        const { handle, absolutePath, resolvedPath, info } = await openAttachment(target);
        await handle.close();
        if (Number(info.size) !== bytes)
            throw new CheckedFileError("file_changed");
        const attachment = {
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
        createdHere.add(attachment);
        managed.set(resolvedPath, attachment);
        if (managed.size > 4096) {
            for (const [file, cached] of managed) {
                if (cached === attachment ||
                    refsByFile.has(cached) ||
                    pending.has(cached) ||
                    discarding.has(cached))
                    continue;
                managed.delete(file);
                createdHere.delete(cached);
                break;
            }
        }
        return attachment;
    }
    function preserve(attachment) {
        retained.add(attachment);
        for (const ref of refsByFile.get(attachment) ?? [])
            draftRefs.delete(ref);
        refsByFile.delete(attachment);
    }
    async function collectDiscarded(attachment, sessionId) {
        if (retained.has(attachment) ||
            discarding.has(attachment) ||
            pending.has(attachment) ||
            refsByFile.has(attachment))
            return;
        discarding.add(attachment);
        let removed = false;
        try {
            const inspected = inspectedFiles.get(attachment);
            if (inspected === undefined)
                return;
            const managedRoot = await resolveManagedRoot(options.workspaceRoot);
            if (managedRoot === null)
                return;
            const sessionDirectory = path.join(managedRoot, safeSession(sessionId));
            const file = await openAttachment(attachment.path);
            await file.handle.close();
            if (path.dirname(file.resolvedPath) !== sessionDirectory ||
                path.dirname(file.absolutePath) !== sessionDirectory ||
                !sameFileVersion(inspected, file.info))
                return;
            removed = await removeManagedAttachment(sessionDirectory, file.resolvedPath, inspected);
            if (removed)
                managed.delete(file.resolvedPath);
        }
        catch (error) {
            if (!(error instanceof AttachmentError || error instanceof CheckedFileError))
                throw error;
        }
        finally {
            if (!removed)
                discarding.delete(attachment);
        }
    }
    async function sweepUploads() {
        const cutoff = now() - UPLOAD_IDLE_MS;
        for (const [uploadId, entry] of chunkUploads) {
            if (entry.touched >= cutoff)
                continue;
            chunkUploads.delete(uploadId);
            await rm(entry.path, { force: true }).catch(() => undefined);
        }
    }
    function liveUpload(uploadId, sessionId) {
        const entry = chunkUploads.get(uploadId);
        if (entry === undefined || entry.sessionId !== sessionId)
            throw new AttachmentError("upload_unknown", "upload is unknown or expired");
        return entry;
    }
    async function writeManagedStream(request, sessionId, maxBytes, source) {
        const name = safeName(request.name);
        const mediaType = mediaTypeOf(name, request.mediaType);
        const limit = source === "upload" && mediaType.startsWith("image/") ? MAX_IMAGE_BYTES : maxBytes;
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
                if (total > limit)
                    throw new AttachmentError("attachment_too_large", `attachment exceeds ${Math.floor(limit / (1024 * 1024))} MiB`);
                if (total > remaining)
                    throw new AttachmentError("attachment_quota_exceeded", "attachment storage quota exceeded");
                await handle.write(chunk);
            }
        }
        catch (error) {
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
    const store = {
        async upload(request, sessionId) {
            const bytes = decodeBase64(request.base64);
            if (bytes === null || bytes.byteLength === 0)
                throw new AttachmentError("invalid_attachment", "attachment data is empty or invalid");
            if (bytes.byteLength > MAX_UPLOAD_BYTES)
                throw new AttachmentError("attachment_too_large", "attachment exceeds 20 MiB");
            await pruneManagedAttachments(options.workspaceRoot, ttlMs, now());
            const used = await managedBytes(options.workspaceRoot);
            if (used + bytes.byteLength > quotaBytes)
                throw new AttachmentError("attachment_quota_exceeded", "attachment storage quota exceeded");
            const name = safeName(request.name);
            const mediaType = mediaTypeOf(name, request.mediaType);
            if (mediaType.startsWith("image/") && bytes.byteLength > MAX_IMAGE_BYTES)
                throw new AttachmentError("attachment_too_large", "image exceeds 5 MiB");
            const directory = await ensureSessionDirectory(options.workspaceRoot, sessionId);
            const target = path.join(directory, `${randomUUID()}-${name}`);
            await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
            return managedAttachment(name, mediaType, target, bytes.byteLength, sessionId, "upload");
        },
        async uploadStream(request, sessionId) {
            return writeManagedStream(request, sessionId, MAX_UPLOAD_BYTES, "upload");
        },
        async openUpload(request, sessionId) {
            await sweepUploads();
            if (chunkUploads.size >= MAX_OPEN_UPLOADS)
                throw new AttachmentError("too_many_uploads", "too many uploads are open");
            if (!Number.isSafeInteger(request.size) || request.size <= 0)
                throw new AttachmentError("invalid_attachment", "upload size is invalid");
            if (request.size > MAX_UPLOAD_BYTES)
                throw new AttachmentError("attachment_too_large", "attachment exceeds 20 MiB");
            const name = safeName(request.name);
            const mediaType = mediaTypeOf(name, request.mediaType);
            if (mediaType.startsWith("image/") && request.size > MAX_IMAGE_BYTES)
                throw new AttachmentError("attachment_too_large", "image exceeds 5 MiB");
            await pruneManagedAttachments(options.workspaceRoot, ttlMs, now());
            const used = await managedBytes(options.workspaceRoot);
            if (used + request.size > quotaBytes)
                throw new AttachmentError("attachment_quota_exceeded", "attachment storage quota exceeded");
            const directory = await ensureSessionDirectory(options.workspaceRoot, sessionId);
            const uploadId = randomUUID();
            const temporary = path.join(directory, `upload-${uploadId}.part`);
            const handle = await open(temporary, "wx", 0o600);
            await handle.close();
            chunkUploads.set(uploadId, {
                sessionId,
                path: temporary,
                name,
                mediaType,
                size: request.size,
                received: 0,
                touched: now(),
            });
            return { uploadId, received: 0 };
        },
        async writeUpload(uploadId, offset, data, sessionId) {
            await sweepUploads();
            const entry = liveUpload(uploadId, sessionId);
            if (!Number.isSafeInteger(offset) || offset !== entry.received)
                throw new AttachmentError("upload_offset", "upload offset does not match", entry.received);
            if (data.byteLength === 0 || data.byteLength > MAX_CHUNK_BYTES)
                throw new AttachmentError("invalid_attachment", "upload chunk size is invalid");
            if (entry.received + data.byteLength > entry.size)
                throw new AttachmentError("upload_incomplete", "upload chunk exceeds the declared size", entry.received);
            const handle = await open(entry.path, "r+");
            try {
                let written = 0;
                while (written < data.byteLength) {
                    const result = await handle.write(data, written, data.byteLength - written, offset + written);
                    if (result.bytesWritten === 0)
                        throw new AttachmentError("upload_incomplete", "upload chunk could not be written");
                    written += result.bytesWritten;
                }
            }
            finally {
                await handle.close();
            }
            entry.received += data.byteLength;
            entry.touched = now();
            return { received: entry.received };
        },
        async closeUpload(uploadId, sessionId) {
            await sweepUploads();
            const entry = liveUpload(uploadId, sessionId);
            if (entry.received !== entry.size)
                throw new AttachmentError("upload_incomplete", "upload is not complete", entry.received);
            chunkUploads.delete(uploadId);
            const target = path.join(path.dirname(entry.path), `${randomUUID()}-${entry.name}`);
            try {
                await rename(entry.path, target);
                return await managedAttachment(entry.name, entry.mediaType, target, entry.size, sessionId, "upload");
            }
            catch (error) {
                await rm(target, { force: true }).catch(() => undefined);
                throw error;
            }
        },
        async cancelUpload(uploadId, sessionId) {
            const entry = chunkUploads.get(uploadId);
            if (entry === undefined || entry.sessionId !== sessionId)
                return;
            chunkUploads.delete(uploadId);
            await rm(entry.path, { force: true }).catch(() => undefined);
        },
        async importCopy(requestedPath, sessionId) {
            const absolute = path.resolve(expandHome(requestedPath));
            const { handle } = await openAttachment(absolute, true);
            const name = path.basename(absolute);
            const stream = handle.createReadStream({ autoClose: false });
            try {
                return await writeManagedStream({ name, mediaType: mediaTypeOf(name), stream }, sessionId, MAX_PATH_ATTACHMENT_BYTES, "user");
            }
            finally {
                stream.destroy();
                await handle.close();
            }
        },
        async fromPath(requestedPath, sessionId) {
            const supplied = resolveWorkspacePath(options.workspaceRoot, requestedPath);
            if (!supplied.ok)
                throw new AttachmentError("invalid_path", "attachment path is invalid");
            if (!supplied.value.withinWorkspace)
                throw new AttachmentError("outside_workspace", "attachment path is outside the workspace");
            if (classifySensitiveRead({
                absolutePath: supplied.value.absolutePath,
                isDirectory: true,
            }) !== null)
                throw new AttachmentError("invalid_path", "sensitive paths cannot be attachments");
            const directoryInfo = await lstat(supplied.value.absolutePath).catch(() => null);
            if (directoryInfo?.isDirectory() === true) {
                const name = path.basename(supplied.value.absolutePath);
                return {
                    id: randomUUID(),
                    name,
                    path: supplied.value.absolutePath,
                    mediaType: "inode/directory",
                    bytes: 0,
                    kind: "folder",
                    source: "user",
                    sessionId,
                    createdAt: new Date().toISOString(),
                    modifiedAtMs: Number(directoryInfo.mtimeMs),
                    ownership: "original",
                };
            }
            const { handle, absolutePath, resolvedPath, workspaceRoot, info } = await openAttachment(requestedPath);
            await handle.close();
            const managedRoot = path.join(workspaceRoot, ...ATTACHMENT_STORAGE_DIRECTORY);
            const insideStorage = isWithin(managedRoot, resolvedPath);
            if (insideStorage &&
                !isWithin(path.join(managedRoot, safeSession(sessionId)), resolvedPath)) {
                throw new AttachmentError("invalid_path", "attachment belongs to a different session");
            }
            const existing = managed.get(resolvedPath);
            if (existing?.sessionId === sessionId) {
                if (discarding.has(existing))
                    throw new AttachmentError("not_found", "draft was removed");
                const inspected = inspectedFiles.get(existing);
                if (inspected !== undefined && sameFileVersion(inspected, info))
                    return existing;
                throw new CheckedFileError("file_changed");
            }
            const name = path.basename(absolutePath);
            const mediaType = mediaTypeOf(name);
            const attachment = {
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
                    if (!sameFileVersion(inspected, file.info))
                        throw new CheckedFileError("file_changed");
                    return await readCheckedBytes(file);
                }
                finally {
                    await file.handle.close();
                }
            }
            catch (error) {
                if (error instanceof CheckedFileError && error.code === "file_too_large")
                    throw new AttachmentError("attachment_too_large", error.message);
                throw error;
            }
        },
        trackDraft(attachment) {
            if (discarding.has(attachment))
                throw new AttachmentError("not_found", "draft was removed");
            if (!createdHere.has(attachment) || retained.has(attachment))
                return undefined;
            if (draftRefs.size >= MAX_TRACKED_DRAFT_REFS) {
                preserve(attachment);
                return undefined;
            }
            const ref = randomUUID();
            const refs = refsByFile.get(attachment) ?? new Set();
            refs.add(ref);
            refsByFile.set(attachment, refs);
            draftRefs.set(ref, attachment);
            return ref;
        },
        reserveSubmission(attachments) {
            if (attachments.some((attachment) => discarding.has(attachment)))
                return null;
            const files = [...new Set(attachments.filter((attachment) => createdHere.has(attachment)))];
            for (const file of files)
                pending.set(file, (pending.get(file) ?? 0) + 1);
            let finished = false;
            return async (accepted) => {
                if (finished)
                    return;
                finished = true;
                const reclaim = [];
                for (const file of files) {
                    const count = (pending.get(file) ?? 1) - 1;
                    if (count === 0)
                        pending.delete(file);
                    else
                        pending.set(file, count);
                    if (accepted) {
                        preserve(file);
                    }
                    else if (released.has(file) && file.sessionId !== undefined) {
                        reclaim.push(collectDiscarded(file, file.sessionId));
                    }
                }
                await Promise.all(reclaim);
            };
        },
        async discardDrafts(sessionId, refs) {
            const candidates = [];
            for (const ref of refs) {
                const attachment = draftRefs.get(ref);
                if (attachment === undefined || attachment.sessionId !== sessionId)
                    continue;
                draftRefs.delete(ref);
                const remaining = refsByFile.get(attachment);
                remaining?.delete(ref);
                if (remaining?.size === 0) {
                    refsByFile.delete(attachment);
                    released.add(attachment);
                    candidates.push(attachment);
                }
            }
            for (const attachment of candidates)
                await collectDiscarded(attachment, sessionId);
        },
    };
    return {
        ...store,
        preserveHistory(sessionId, attachments) {
            for (const { path: attachmentPath } of attachments) {
                const file = managed.get(attachmentPath);
                if (file?.sessionId === sessionId)
                    preserve(file);
            }
        },
    };
}
async function removeManagedAttachment(sessionDirectory, attachmentPath, inspected) {
    const linux = process.platform === "linux";
    const directory = linux
        ? await open(sessionDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        : null;
    try {
        const root = directory === null ? sessionDirectory : `/proc/self/fd/${directory.fd}`;
        if ((await realpath(root)) !== sessionDirectory)
            return false;
        const target = path.join(root, path.basename(attachmentPath));
        const info = await lstat(target, { bigint: true });
        if (!info.isFile() || !sameFileVersion(inspected, info))
            return false;
        await rm(target);
        return true;
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
        return false;
    }
    finally {
        await directory?.close();
    }
}
export async function deleteSessionAttachments(workspaceRoot, sessionId) {
    const managedRoot = await resolveManagedRoot(workspaceRoot);
    if (managedRoot === null)
        return;
    const target = path.join(managedRoot, safeSession(sessionId));
    let info;
    try {
        info = await lstat(target);
    }
    catch {
        return;
    }
    if (info.isSymbolicLink() || !info.isDirectory())
        throw new AttachmentError("unsafe_storage", "attachment session directory is not safe");
    const resolved = await realpath(target);
    if (!isWithin(managedRoot, resolved))
        throw new AttachmentError("unsafe_storage", "attachment session directory escapes storage");
    await rm(resolved, { recursive: true, force: true });
}
export async function pruneManagedAttachments(workspaceRoot, ttlMs, nowMs) {
    const managedRoot = await resolveManagedRoot(workspaceRoot);
    if (managedRoot === null)
        return;
    for (const file of await listManagedFiles(managedRoot)) {
        try {
            const info = await lstat(file);
            if (info.isFile() && nowMs - info.mtimeMs > ttlMs)
                await rm(file, { force: true });
        }
        catch {
            // A concurrent cleanup may already have removed it.
        }
    }
}
export async function managedBytes(workspaceRoot) {
    const managedRoot = await resolveManagedRoot(workspaceRoot);
    if (managedRoot === null)
        return 0;
    let total = 0;
    for (const file of await listManagedFiles(managedRoot)) {
        try {
            const info = await lstat(file);
            if (info.isFile())
                total += info.size;
        }
        catch {
            // Ignore files removed during the scan.
        }
    }
    return total;
}
async function resolveManagedRoot(workspaceRoot) {
    const workspaceReal = await realpath(workspaceRoot);
    let current = workspaceReal;
    for (const segment of ATTACHMENT_STORAGE_DIRECTORY) {
        current = path.join(current, segment);
        let info;
        try {
            info = await lstat(current);
        }
        catch {
            return null;
        }
        if (info.isSymbolicLink() || !info.isDirectory())
            return null;
        const resolved = await realpath(current);
        if (!isWithin(workspaceReal, resolved))
            return null;
        current = resolved;
    }
    return current;
}
async function listManagedFiles(root) {
    const files = [];
    async function visit(directory) {
        try {
            const entries = await readdir(directory, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isSymbolicLink())
                    continue;
                const full = path.join(directory, entry.name);
                if (entry.isDirectory())
                    await visit(full);
                else if (entry.isFile())
                    files.push(full);
            }
        }
        catch {
            // A missing or unreadable directory contributes no managed files.
        }
    }
    await visit(root);
    return files;
}
async function ensureSessionDirectory(workspaceRoot, sessionId) {
    const workspaceReal = await realpath(workspaceRoot);
    let current = workspaceReal;
    for (const segment of [...ATTACHMENT_STORAGE_DIRECTORY, safeSession(sessionId)]) {
        current = path.join(current, segment);
        let info;
        try {
            info = await lstat(current);
        }
        catch (error) {
            const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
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
function isWithin(root, target) {
    return target === root || target.startsWith(`${root}${path.sep}`);
}
function decodeBase64(value) {
    const raw = value.includes(",") ? value.slice(value.indexOf(",") + 1) : value;
    if (raw.length === 0)
        return null;
    try {
        const decoded = Buffer.from(raw, "base64");
        return decoded.byteLength > 0 ? decoded : null;
    }
    catch {
        return null;
    }
}
function safeSession(value) {
    return /^[A-Za-z0-9-]+$/.test(value) ? value : "session";
}
function expandHome(value) {
    if (value === "~")
        return homedir();
    if (value.startsWith("~/") || value.startsWith("~\\"))
        return path.join(homedir(), value.slice(2));
    return value;
}
function safeName(value) {
    const base = path.basename(value.trim()) || "attachment";
    const cleaned = stripControlCharacters(base).replace(/[\\/]/g, "_").slice(0, 120).trim();
    return cleaned.length === 0 ? "attachment" : cleaned;
}
function stripControlCharacters(value) {
    let output = "";
    for (const character of value) {
        const codePoint = character.codePointAt(0);
        if (codePoint === undefined || codePoint < 0x20 || codePoint === 0x7f)
            continue;
        output += character;
    }
    return output;
}
