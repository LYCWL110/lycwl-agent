import { lstat, readFile } from "node:fs/promises";
import { mediaTypeOf } from "../../domain/attachment/attachment.js";
import { classifySensitiveRead, resolveWorkspacePath, } from "../../services/permission/workspace-path.js";
import { openZip, ZipError } from "./zip-reader.js";
const OUTPUT_MAX_CHARS = 20_000;
const MAX_DOCUMENT_BYTES = 128 * 1024 * 1024;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_LISTED_ENTRIES = 500;
export const DOCUMENT_READERS = [
    {
        id: "docx",
        extensions: ["docx"],
        mediaTypes: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
        read: ({ archive }) => {
            const xml = entryText(archive, "word/document.xml");
            return {
                format: "docx",
                text: xmlText(xml, [
                    [/<\/w:p>/gu, "\n"],
                    [/<w:br\s*\/>/gu, "\n"],
                    [/<w:tab\s*\/>/gu, "\t"],
                ]),
            };
        },
    },
    {
        id: "xlsx",
        extensions: ["xlsx", "xlsm"],
        mediaTypes: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
        read: ({ archive }) => ({ format: "xlsx", text: xlsxText(archive) }),
    },
    {
        id: "pptx",
        extensions: ["pptx"],
        mediaTypes: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
        read: ({ archive }) => ({ format: "pptx", text: pptxText(archive) }),
    },
    {
        id: "opendocument",
        extensions: ["odt", "ods", "odp"],
        mediaTypes: [
            "application/vnd.oasis.opendocument.text",
            "application/vnd.oasis.opendocument.spreadsheet",
            "application/vnd.oasis.opendocument.presentation",
        ],
        read: ({ archive }) => {
            const xml = entryText(archive, "content.xml");
            return {
                format: "opendocument",
                text: xmlText(xml, [
                    [/<\/text:p>/gu, "\n"],
                    [/<text:tab\s*\/>/gu, "\t"],
                    [/<text:line-break\s*\/>/gu, "\n"],
                    [/<text:s\s*\/>/gu, " "],
                ]),
            };
        },
    },
    {
        id: "zip",
        extensions: ["zip"],
        mediaTypes: ["application/zip"],
        read: ({ archive, entry }) => ({ format: "zip", text: zipText(archive, entry) }),
    },
];
export function findDocumentReader(name, mediaType) {
    const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
    const normalized = mediaType.toLowerCase();
    return (DOCUMENT_READERS.find((reader) => reader.extensions.includes(extension) || reader.mediaTypes.includes(normalized)) ?? null);
}
export const READ_DOCUMENT_DEFINITION = {
    name: "read_document",
    version: "1",
    sideEffectClass: "read_only",
    requiresApproval: false,
    concurrencySafe: false,
};
export function createReadDocumentTool(dependencies) {
    return {
        getDefinition(toolName) {
            return toolName === READ_DOCUMENT_DEFINITION.name ? READ_DOCUMENT_DEFINITION : null;
        },
        async execute(request) {
            const parsed = parseArguments(request.arguments);
            if (!parsed.ok)
                return { status: "failed", safeCode: parsed.code, text: null };
            if (request.signal?.aborted)
                return { status: "failed", safeCode: "tool_cancelled", text: null };
            const resolved = resolveWorkspacePath(dependencies.workspaceRoot, parsed.value.path);
            if (!resolved.ok)
                return { status: "failed", safeCode: resolved.code, text: null };
            if (!resolved.value.withinWorkspace)
                return { status: "failed", safeCode: "outside_workspace", text: null };
            if (classifySensitiveRead({ absolutePath: resolved.value.absolutePath, isDirectory: false }))
                return { status: "failed", safeCode: "sensitive_path", text: null };
            let info;
            try {
                info = await lstat(resolved.value.absolutePath);
            }
            catch (error) {
                const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
                return {
                    status: "failed",
                    safeCode: code === "ENOENT" ? "not_found" : "invalid_path",
                    text: null,
                };
            }
            if (info.isSymbolicLink())
                return { status: "failed", safeCode: "symbolic_link", text: null };
            if (!info.isFile())
                return { status: "failed", safeCode: "not_a_file", text: null };
            if (info.size > MAX_DOCUMENT_BYTES)
                return { status: "failed", safeCode: "document_too_large", text: null };
            const name = resolved.value.absolutePath.split(/[\\/]/u).at(-1) ?? "document";
            const reader = findDocumentReader(name, mediaTypeOf(name));
            if (reader === null) {
                return {
                    status: "failed",
                    safeCode: "unsupported_document_format",
                    text: `read_document supports: ${[
                        ...new Set(DOCUMENT_READERS.flatMap((candidate) => candidate.extensions)),
                    ]
                        .map((extension) => `.${extension}`)
                        .join(", ")}`,
                };
            }
            if (parsed.value.entry !== undefined && reader.id !== "zip") {
                return {
                    status: "failed",
                    safeCode: "unsupported_argument",
                    text: "entry is only valid for .zip archives",
                };
            }
            let bytes;
            try {
                bytes = await readFile(resolved.value.absolutePath);
            }
            catch {
                return { status: "failed", safeCode: "document_read_failed", text: null };
            }
            let read;
            try {
                read = reader.read({
                    archive: openZip(bytes),
                    ...(parsed.value.entry === undefined ? {} : { entry: parsed.value.entry }),
                });
            }
            catch (error) {
                if (error instanceof ZipError)
                    return { status: "failed", safeCode: error.code, text: null };
                return { status: "failed", safeCode: "invalid_archive", text: null };
            }
            const text = read.text.trim();
            if (text.length === 0) {
                return {
                    status: "failed",
                    safeCode: "document_no_text",
                    text: "read_document: no extractable text in this file.",
                };
            }
            const bounded = text.length > OUTPUT_MAX_CHARS
                ? `${text.slice(0, OUTPUT_MAX_CHARS)}\n[text truncated at ${OUTPUT_MAX_CHARS} characters]`
                : text;
            return {
                status: "succeeded",
                text: [
                    `read_document: ${resolved.value.absolutePath}`,
                    `format ${read.format}`,
                    `bytes ${info.size}`,
                    bounded,
                ].join("\n"),
            };
        },
    };
}
function parseArguments(input) {
    if (typeof input !== "object" || input === null || Array.isArray(input))
        return { ok: false, code: "invalid_arguments" };
    const record = input;
    const requested = record["path"];
    if (typeof requested !== "string" || requested.length === 0)
        return { ok: false, code: "invalid_arguments" };
    const entry = record["entry"];
    if (entry !== undefined && (typeof entry !== "string" || entry.length === 0))
        return { ok: false, code: "invalid_arguments" };
    return {
        ok: true,
        value: {
            path: requested,
            ...(entry === undefined ? {} : { entry: entry }),
        },
    };
}
function entryText(archive, name) {
    const entry = archive.entries.find((candidate) => candidate.name === name);
    if (entry === undefined)
        throw new ZipError("archive_entry_unreadable", `missing archive entry ${name}`);
    return archive.read(entry, MAX_ENTRY_BYTES).toString("utf8");
}
function xmlText(xml, replacements) {
    let text = xml;
    for (const [pattern, value] of replacements)
        text = text.replace(pattern, value);
    text = text.replace(/<[^>]*>/gu, "");
    return decodeEntities(text)
        .replace(/\r\n?/gu, "\n")
        .replace(/[ \t]+\n/gu, "\n")
        .replace(/\n{3,}/gu, "\n\n");
}
function pptxText(archive) {
    const slides = archive.entries
        .map((entry) => ({ entry, match: /^ppt\/slides\/slide(\d+)\.xml$/u.exec(entry.name) }))
        .filter((item) => item.match !== null)
        .sort((left, right) => Number(left.match[1]) - Number(right.match[1]));
    if (slides.length === 0)
        throw new ZipError("archive_entry_unreadable", "no presentation slides found");
    return slides
        .map(({ entry, match }) => {
        const text = xmlText(archive.read(entry, MAX_ENTRY_BYTES).toString("utf8"), [
            [/<\/a:p>/gu, "\n"],
            [/<a:br\s*\/>/gu, "\n"],
            [/<a:tab\s*\/>/gu, "\t"],
        ]).trim();
        return `--- slide ${Number(match[1])} ---\n${text}`;
    })
        .join("\n\n");
}
function xlsxText(archive) {
    const sharedEntry = archive.entries.find((entry) => entry.name === "xl/sharedStrings.xml");
    const shared = sharedEntry === undefined
        ? []
        : [
            ...archive
                .read(sharedEntry, MAX_ENTRY_BYTES)
                .toString("utf8")
                .matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gu),
        ].map((match) => allText(match[1] ?? ""));
    const sheets = archive.entries
        .map((entry) => ({ entry, match: /^xl\/worksheets\/sheet(\d+)\.xml$/u.exec(entry.name) }))
        .filter((item) => item.match !== null)
        .sort((left, right) => Number(left.match[1]) - Number(right.match[1]));
    if (sheets.length === 0)
        throw new ZipError("archive_entry_unreadable", "no spreadsheet sheets found");
    const blocks = sheets.map(({ entry, match }) => {
        const xml = archive.read(entry, MAX_ENTRY_BYTES).toString("utf8");
        const rows = [];
        for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gu)) {
            const cells = [];
            for (const cell of (row[1] ?? "").matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gu)) {
                const attributes = cell[1] ?? "";
                const type = /\bt="([^"]+)"/u.exec(attributes)?.[1];
                const raw = /<v>([\s\S]*?)<\/v>/u.exec(cell[2] ?? "")?.[1] ?? "";
                if (type === "inlineStr")
                    cells.push(allText(cell[2] ?? ""));
                else if (type === "s")
                    cells.push(shared[Number(raw)] ?? "");
                else
                    cells.push(decodeEntities(raw));
            }
            if (cells.some((cell) => cell.length > 0))
                rows.push(cells.join("\t"));
        }
        return `--- sheet ${Number(match[1])} ---\n${rows.join("\n")}`;
    });
    return blocks.join("\n\n");
}
function zipText(archive, entry) {
    if (entry !== undefined) {
        const found = archive.entries.find((candidate) => candidate.name === entry);
        if (found === undefined)
            throw new ZipError("archive_entry_unreadable", `archive entry not found: ${entry}`);
        return archive.read(found, MAX_ENTRY_BYTES).toString("utf8");
    }
    const files = archive.entries.filter((candidate) => !candidate.name.endsWith("/"));
    const listed = files.slice(0, MAX_LISTED_ENTRIES).map((candidate) => {
        return `${candidate.name}\t${candidate.uncompressedSize} B`;
    });
    if (files.length > MAX_LISTED_ENTRIES)
        listed.push(`[${files.length - MAX_LISTED_ENTRIES} more entries omitted]`);
    return listed.join("\n");
}
function allText(xml) {
    return decodeEntities([...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gu)].map((match) => match[1] ?? "").join(""));
}
function decodeEntities(value) {
    return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (entity, body) => {
        const code = body.toLowerCase();
        if (code === "amp")
            return "&";
        if (code === "lt")
            return "<";
        if (code === "gt")
            return ">";
        if (code === "quot")
            return '"';
        if (code === "apos")
            return "'";
        const numeric = code.startsWith("#x")
            ? Number.parseInt(code.slice(2), 16)
            : Number.parseInt(code.slice(1), 10);
        return Number.isSafeInteger(numeric) && numeric >= 0 && numeric <= 0x10ffff
            ? String.fromCodePoint(numeric)
            : entity;
    });
}
