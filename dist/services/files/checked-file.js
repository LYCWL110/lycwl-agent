import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { decideResolvedReadPermission } from "../permission/resolved-read-policy.js";
import { classifySensitiveRead, resolveWorkspacePath, } from "../permission/workspace-path.js";
const MESSAGES = {
    invalid_path: "file path is invalid or unreadable",
    outside_workspace: "file path is outside the workspace",
    sensitive_path: "sensitive paths cannot be read here",
    not_found: "file does not exist",
    not_a_file: "path is not a regular file",
    symbolic_link: "symbolic links cannot be read here",
    file_too_large: "file exceeds the size limit",
    file_changed: "file changed while preparing to read it",
};
export class CheckedFileError extends Error {
    code;
    constructor(code) {
        super(MESSAGES[code] ??
            MESSAGES.invalid_path);
        this.code = code;
    }
}
export async function openCheckedFile(workspaceRoot, requestedPath, maxBytes, allowOutsideWorkspace = false) {
    const supplied = resolveWorkspacePath(workspaceRoot, requestedPath);
    if (!supplied.ok)
        throw new CheckedFileError(supplied.code);
    const { absolutePath, withinWorkspace } = supplied.value;
    if (classifySensitiveRead({ absolutePath, isDirectory: false }) !== null)
        throw new CheckedFileError("sensitive_path");
    if (!withinWorkspace && !allowOutsideWorkspace)
        throw new CheckedFileError("outside_workspace");
    try {
        const original = await lstat(absolutePath, { bigint: true });
        if (original.isSymbolicLink())
            throw new CheckedFileError("symbolic_link");
        if (!original.isFile())
            throw new CheckedFileError("not_a_file");
        const [root, resolvedPath] = await Promise.all([
            realpath(workspaceRoot),
            realpath(absolutePath),
        ]);
        const decision = decideResolvedReadPermission(root, {
            requestedPath: withinWorkspace
                ? path.relative(supplied.value.workspaceRoot, absolutePath)
                : absolutePath,
            resolvedPath,
            isDirectory: false,
            isSymbolicLink: false,
        });
        if (decision.outcome === "approval_required") {
            if (decision.reason !== "outside_workspace")
                throw new CheckedFileError("sensitive_path");
            if (!allowOutsideWorkspace)
                throw new CheckedFileError("symbolic_link");
        }
        else if (decision.outcome !== "allowed") {
            throw new CheckedFileError("invalid_path");
        }
        if (original.size > BigInt(maxBytes))
            throw new CheckedFileError("file_too_large");
        const handle = await open(resolvedPath, process.platform === "win32"
            ? constants.O_RDONLY
            : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const opened = await handle.stat({ bigint: true });
            // Validate the opened file before giving its descriptor to a reader.
            if (!opened.isFile() ||
                !sameFileVersion(original, opened) ||
                (await realpath(absolutePath)) !== resolvedPath ||
                (process.platform === "linux" &&
                    (await realpath(`/proc/self/fd/${handle.fd}`)) !== resolvedPath))
                throw new CheckedFileError("file_changed");
            return { handle, absolutePath, resolvedPath, workspaceRoot: root, info: opened };
        }
        catch (error) {
            await handle.close();
            throw error;
        }
    }
    catch (error) {
        if (error instanceof CheckedFileError)
            throw error;
        const code = error.code;
        throw new CheckedFileError(code === "ENOENT" ? "not_found" : "invalid_path");
    }
}
export async function readCheckedFile(workspaceRoot, requestedPath, maxBytes) {
    const file = await openCheckedFile(workspaceRoot, requestedPath, maxBytes);
    try {
        return { absolutePath: file.absolutePath, bytes: await readCheckedBytes(file) };
    }
    finally {
        await file.handle.close();
    }
}
export async function readCheckedBytes({ handle, info, }) {
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0)
            throw new CheckedFileError("file_changed");
        offset += bytesRead;
    }
    if (!sameFileVersion(info, await handle.stat({ bigint: true })))
        throw new CheckedFileError("file_changed");
    return bytes;
}
export function sameFileVersion(left, right) {
    return (left.dev === right.dev &&
        left.ino === right.ino &&
        left.size === right.size &&
        left.mtimeNs === right.mtimeNs &&
        left.ctimeNs === right.ctimeNs);
}
