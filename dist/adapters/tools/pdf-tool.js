import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifySensitiveRead, resolveWorkspacePath, } from "../../services/permission/workspace-path.js";
import { extractPdfText } from "./pdf-js.js";
const OUTPUT_MAX_CHARS = 20_000;
const MAX_PDF_BYTES = 64 * 1024 * 1024;
const RUN_TIMEOUT_MS = 30_000;
const MAX_OCR_PAGES = 8;
export const READ_PDF_DEFINITION = {
    name: "read_pdf",
    version: "1",
    sideEffectClass: "read_only",
    requiresApproval: false,
    concurrencySafe: false,
};
export function createReadPdfTool(dependencies) {
    const run = dependencies.run ?? runPdfCommand;
    const ocr = dependencies.ocr ?? runPdfOcr;
    return {
        getDefinition(toolName) {
            return toolName === READ_PDF_DEFINITION.name ? READ_PDF_DEFINITION : null;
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
            if (info.size > MAX_PDF_BYTES)
                return { status: "failed", safeCode: "pdf_too_large", text: null };
            let jsPdf = null;
            const loadJsPdf = () => {
                if (jsPdf === null)
                    jsPdf = readFile(resolved.value.absolutePath)
                        .then((bytes) => extractPdfText(bytes))
                        .catch(() => null);
                return jsPdf;
            };
            const pages = await readPageCount(resolved.value.absolutePath, run, loadJsPdf);
            if (parsed.value.info === true) {
                return {
                    status: "succeeded",
                    text: [
                        `read_pdf: ${resolved.value.absolutePath}`,
                        `bytes ${info.size}`,
                        `pages ${pages ?? "unknown"}`,
                    ].join("\n"),
                };
            }
            const range = parsePageRange(parsed.value.pages, pages);
            if (!range.ok)
                return { status: "failed", safeCode: range.code, text: null };
            const args = [
                ...(range.first === undefined ? [] : ["-f", String(range.first)]),
                ...(range.last === undefined ? [] : ["-l", String(range.last)]),
                "-layout",
                "-enc",
                "UTF-8",
                resolved.value.absolutePath,
                "-",
            ];
            let text = null;
            let failureCode = "pdf_extract_failed";
            try {
                const result = await run("pdftotext", args);
                if (result.code === 0) {
                    text = result.stdout.trim();
                }
                else {
                    // A missing binary and a damaged file both need the JS fallback: the
                    // external tool is the fast path, not the only path.
                    failureCode =
                        result.stderr.trim().length > 0 ? "pdf_extract_failed" : "pdf_tool_unavailable";
                }
            }
            catch (error) {
                const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
                failureCode = code === "ENOENT" ? "pdf_tool_unavailable" : "pdf_extract_failed";
            }
            if (text === null) {
                const parsedPdf = await loadJsPdf();
                if (parsedPdf !== null)
                    text = jsTextForRange(parsedPdf, range);
            }
            if (text === null) {
                return { status: "failed", safeCode: failureCode, text: null };
            }
            let ocrUsed = false;
            let ocrLimited = false;
            if (text.length === 0) {
                if (parsed.value.ocr !== true) {
                    return {
                        status: "failed",
                        safeCode: "pdf_no_text",
                        text: "read_pdf: no extractable text; the PDF may be scanned. Retry with ocr:true to render and OCR the pages.",
                    };
                }
                const first = range.first ?? 1;
                const requestedLast = range.last ?? pages ?? first + MAX_OCR_PAGES - 1;
                const last = Math.min(requestedLast, first + MAX_OCR_PAGES - 1);
                ocrLimited = last < requestedLast;
                try {
                    text = (await ocr(resolved.value.absolutePath, first, last)).trim();
                    ocrUsed = true;
                }
                catch (error) {
                    const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
                    return {
                        status: "failed",
                        safeCode: code === "ENOENT" ? "ocr_tool_unavailable" : "ocr_failed",
                        text: null,
                    };
                }
                if (text.length === 0) {
                    return {
                        status: "failed",
                        safeCode: "pdf_no_text",
                        text: "read_pdf: OCR produced no text for the selected pages.",
                    };
                }
            }
            const bounded = text.length > OUTPUT_MAX_CHARS
                ? `${text.slice(0, OUTPUT_MAX_CHARS)}\n[text truncated at ${OUTPUT_MAX_CHARS} characters]`
                : text;
            return {
                status: "succeeded",
                text: [
                    `read_pdf: ${resolved.value.absolutePath}`,
                    `pages ${range.first ?? 1}-${range.last ?? pages ?? "end"} of ${pages ?? "unknown"}`,
                    ...(ocrUsed
                        ? [`method ocr${ocrLimited ? ` (limited to ${MAX_OCR_PAGES} pages per call)` : ""}`]
                        : []),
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
    const pages = record["pages"];
    if (pages !== undefined && (typeof pages !== "string" || pages.length === 0))
        return { ok: false, code: "invalid_arguments" };
    const info = record["info"];
    if (info !== undefined && typeof info !== "boolean")
        return { ok: false, code: "invalid_arguments" };
    const ocr = record["ocr"];
    if (ocr !== undefined && typeof ocr !== "boolean")
        return { ok: false, code: "invalid_arguments" };
    return {
        ok: true,
        value: {
            path: requested,
            ...(pages === undefined ? {} : { pages: pages }),
            ...(info === undefined ? {} : { info: info }),
            ...(ocr === undefined ? {} : { ocr: ocr }),
        },
    };
}
function parsePageRange(raw, pages) {
    if (raw === undefined || raw === "all")
        return { ok: true };
    const match = /^(\d+)(?:-(\d+))?$/.exec(raw.trim());
    if (match === null)
        return { ok: false, code: "invalid_pages" };
    const first = Number(match[1]);
    const last = match[2] === undefined ? first : Number(match[2]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first)
        return { ok: false, code: "invalid_pages" };
    if (pages !== null && last > pages)
        return { ok: false, code: "pages_out_of_range" };
    return { ok: true, first, last };
}
async function readPageCount(file, run, loadJsPdf) {
    try {
        const result = await run("pdfinfo", [file]);
        if (result.code === 0) {
            const match = /^Pages:\s+(\d+)\s*$/m.exec(result.stdout);
            if (match !== null) {
                const pages = Number(match[1]);
                if (Number.isSafeInteger(pages) && pages > 0)
                    return pages;
            }
        }
    }
    catch {
        // Fall through to the built-in parser.
    }
    const parsed = await loadJsPdf();
    return parsed?.pageCount ?? null;
}
function jsTextForRange(parsed, range) {
    const first = range.first ?? 1;
    const last = range.last ?? parsed.pages.length;
    return parsed.pages
        .slice(first - 1, last)
        .join("\n\n")
        .trim();
}
function runPdfCommand(command, args) {
    return new Promise((resolve, reject) => {
        execFile(command, [...args], { encoding: "utf8", timeout: RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
            if (error !== null) {
                if ("code" in error && typeof error.code === "number") {
                    resolve({ code: error.code, stdout, stderr });
                    return;
                }
                reject(error);
                return;
            }
            resolve({ code: 0, stdout, stderr });
        });
    });
}
/** Render the selected pages with pdftoppm and OCR each with tesseract. */
async function runPdfOcr(file, first, last) {
    const directory = await mkdtemp(path.join(tmpdir(), "lycwl-ocr-"));
    const language = process.env["LYCWL_OCR_LANG"]?.trim() ?? "";
    try {
        const pages = [];
        for (let page = first; page <= last; page += 1) {
            const prefix = path.join(directory, `page-${page}`);
            await execPdfCommand("pdftoppm", [
                "-r",
                "150",
                "-png",
                "-f",
                String(page),
                "-l",
                String(page),
                "-singlefile",
                file,
                prefix,
            ]);
            pages.push(await execPdfCommand("tesseract", [
                `${prefix}.png`,
                "stdout",
                "-l",
                language.length > 0 ? language : "eng",
            ]));
        }
        return pages.join("\n\n");
    }
    finally {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
}
function execPdfCommand(command, args) {
    return new Promise((resolve, reject) => {
        execFile(command, [...args], { encoding: "utf8", timeout: RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
            if (error === null) {
                resolve(stdout);
                return;
            }
            reject(error);
        });
    });
}
