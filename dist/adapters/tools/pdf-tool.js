import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NATIVE_IMAGE_MAX_BYTES } from "../../domain/attachment/limits.js";
import { CheckedFileError, readCheckedFile } from "../../services/files/checked-file.js";
import { assertProtectedBytes, assertProtectedValue, ProtectedDeliveryError, } from "../../services/security/guarded-delivery.js";
import { extractPdfText, PdfParseLimitError } from "./pdf-js.js";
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
            const renderPage = parsed.value.renderPage;
            if (renderPage !== undefined && dependencies.imageInputSupported !== true) {
                return {
                    status: "failed",
                    safeCode: "image_input_unavailable",
                    text: "The current model does not declare image input. Read the PDF as text or use OCR.",
                };
            }
            let file;
            try {
                file = await readCheckedFile(dependencies.workspaceRoot, parsed.value.path, MAX_PDF_BYTES);
            }
            catch (error) {
                const code = error instanceof CheckedFileError ? error.code : "pdf_read_failed";
                return {
                    status: "failed",
                    safeCode: code === "file_too_large" ? "pdf_too_large" : code,
                    text: null,
                };
            }
            let jsPdf;
            let parserLimited = false;
            const loadJsPdf = () => {
                if (jsPdf === undefined) {
                    try {
                        jsPdf = extractPdfText(file.bytes);
                    }
                    catch (error) {
                        parserLimited = error instanceof PdfParseLimitError;
                        jsPdf = null;
                    }
                }
                return jsPdf;
            };
            if (renderPage !== undefined) {
                try {
                    await dependencies.refreshOwnedKeys?.();
                    const registry = dependencies.ownedKeys;
                    if (registry !== undefined && registry.keys.length > 0) {
                        assertProtectedBytes(registry, file.bytes);
                        const args = [
                            "-f",
                            String(renderPage),
                            "-l",
                            String(renderPage),
                            "-enc",
                            "UTF-8",
                            "-",
                            "-",
                        ];
                        const extracted = await run("pdftotext", args, file.bytes, request.signal).catch(() => null);
                        const guardText = extracted?.code === 0 ? extracted.stdout : loadJsPdf()?.pages[renderPage - 1];
                        if (!guardText?.trim()) {
                            return {
                                status: "failed",
                                safeCode: request.signal?.aborted ? "tool_cancelled" : "pdf_render_unverified_text",
                                text: "This PDF page has no verifiable text layer for the credential check. Use read_pdf with ocr:true to read a scanned page.",
                            };
                        }
                        assertProtectedValue(registry, guardText);
                    }
                    const image = await renderPdfPage(file.bytes, renderPage, request.signal);
                    return {
                        status: "succeeded",
                        text: `read_pdf: rendered page ${renderPage} of ${file.absolutePath}`,
                        image: { mediaType: "image/png", base64: image.toString("base64") },
                    };
                }
                catch (error) {
                    if (error instanceof ProtectedDeliveryError) {
                        return {
                            status: "failed",
                            safeCode: "protected_delivery_blocked",
                            text: null,
                            deliveryBlocked: error.reason,
                        };
                    }
                    const unavailable = error instanceof Error && "code" in error && error.code === "ENOENT";
                    return {
                        status: "failed",
                        safeCode: request.signal?.aborted
                            ? "tool_cancelled"
                            : unavailable
                                ? "pdf_render_unavailable"
                                : "pdf_render_failed",
                        text: unavailable ? "Page rendering requires pdftoppm." : null,
                    };
                }
            }
            const pages = await readPageCount(file.bytes, run, loadJsPdf, request.signal);
            if (request.signal?.aborted)
                return { status: "failed", safeCode: "tool_cancelled", text: null };
            if (parsed.value.info === true) {
                return {
                    status: "succeeded",
                    text: [
                        `read_pdf: ${file.absolutePath}`,
                        `bytes ${file.bytes.byteLength}`,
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
                "-",
                "-",
            ];
            let text = null;
            let failureCode = "pdf_extract_failed";
            try {
                const result = await run("pdftotext", args, file.bytes, request.signal);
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
                const parsedPdf = loadJsPdf();
                if (parsedPdf !== null)
                    text = jsTextForRange(parsedPdf, range);
            }
            if (text === null) {
                return {
                    status: "failed",
                    safeCode: parserLimited ? "pdf_parse_limit" : failureCode,
                    text: null,
                };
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
                    text = (await ocr(file.bytes, first, last)).trim();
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
                    `read_pdf: ${file.absolutePath}`,
                    `pages ${range.first ?? 1}-${range.last ?? pages ?? "end"} of ${pages ?? "unknown"}`,
                    ...(ocrUsed
                        ? [`method ocr${ocrLimited ? ` (limited to ${MAX_OCR_PAGES} pages per call)` : ""}`]
                        : []),
                    `bytes ${file.bytes.byteLength}`,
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
    const renderPage = record["renderPage"];
    if (renderPage !== undefined &&
        (typeof renderPage !== "number" ||
            !Number.isSafeInteger(renderPage) ||
            renderPage < 1 ||
            pages !== undefined ||
            info === true ||
            ocr === true))
        return { ok: false, code: "invalid_arguments" };
    return {
        ok: true,
        value: {
            path: requested,
            ...(pages === undefined ? {} : { pages: pages }),
            ...(info === undefined ? {} : { info: info }),
            ...(ocr === undefined ? {} : { ocr: ocr }),
            ...(renderPage === undefined ? {} : { renderPage }),
        },
    };
}
function renderPdfPage(input, page, signal) {
    return new Promise((resolve, reject) => {
        const child = execFile("pdftoppm", ["-f", String(page), "-l", String(page), "-scale-to", "1600", "-png", "-singlefile", "-"], {
            encoding: "buffer",
            timeout: RUN_TIMEOUT_MS,
            maxBuffer: NATIVE_IMAGE_MAX_BYTES,
            ...(signal === undefined ? {} : { signal }),
        }, (error, stdout) => {
            if (error !== null)
                reject(error);
            else if (stdout.length === 0)
                reject(new Error("PDF page could not be rendered"));
            else
                resolve(stdout);
        });
        child.stdin?.on("error", () => undefined).end(input);
    });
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
async function readPageCount(input, run, loadJsPdf, signal) {
    try {
        const result = await run("pdfinfo", ["-"], input, signal);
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
    const parsed = signal?.aborted ? null : loadJsPdf();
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
function runPdfCommand(command, args, input, signal) {
    return new Promise((resolve, reject) => {
        const child = execFile(command, [...args], {
            encoding: "utf8",
            timeout: RUN_TIMEOUT_MS,
            maxBuffer: 8 * 1024 * 1024,
            ...(signal === undefined ? {} : { signal }),
        }, (error, stdout, stderr) => {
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
        // The parser may exit before consuming stdin. Its exit status is authoritative.
        child.stdin?.on("error", () => undefined).end(input);
    });
}
/** Render the selected pages with pdftoppm and OCR each with tesseract. */
async function runPdfOcr(input, first, last) {
    const directory = await mkdtemp(path.join(tmpdir(), "lycwl-ocr-"));
    const language = process.env["LYCWL_OCR_LANG"]?.trim() ?? "";
    try {
        const snapshot = path.join(directory, "input.pdf");
        await writeFile(snapshot, input, { flag: "wx", mode: 0o600 });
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
                snapshot,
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
async function execPdfCommand(command, args) {
    const result = await runPdfCommand(command, args);
    if (result.code !== 0)
        throw new Error(`${command} failed`);
    return result.stdout;
}
