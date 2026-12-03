import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import type {
  ToolDefinition,
  ToolExecutionRequest,
  ToolExecutionResult,
  ToolExecutor,
} from "../../ports/tool-executor.ts";
import {
  classifySensitiveRead,
  resolveWorkspacePath,
} from "../../services/permission/workspace-path.ts";
import { extractPdfText, type JsPdfText } from "./pdf-js.ts";

const OUTPUT_MAX_CHARS = 20_000;
const MAX_PDF_BYTES = 64 * 1024 * 1024;
const RUN_TIMEOUT_MS = 30_000;

export type PdfCommandResult = Readonly<{
  code: number;
  stdout: string;
  stderr: string;
}>;

export type PdfToolDependencies = Readonly<{
  workspaceRoot: string;
  /** Injected so tests do not need a system pdftotext. */
  run?: (command: string, args: readonly string[]) => Promise<PdfCommandResult>;
}>;

export const READ_PDF_DEFINITION: ToolDefinition = {
  name: "read_pdf",
  version: "1",
  sideEffectClass: "read_only",
  requiresApproval: false,
  concurrencySafe: false,
};

export function createReadPdfTool(dependencies: PdfToolDependencies): ToolExecutor {
  const run = dependencies.run ?? runPdfCommand;
  return {
    getDefinition(toolName: string): ToolDefinition | null {
      return toolName === READ_PDF_DEFINITION.name ? READ_PDF_DEFINITION : null;
    },

    async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
      const parsed = parseArguments(request.arguments);
      if (!parsed.ok) return { status: "failed", safeCode: parsed.code, text: null };
      if (request.signal?.aborted)
        return { status: "failed", safeCode: "tool_cancelled", text: null };

      const resolved = resolveWorkspacePath(dependencies.workspaceRoot, parsed.value.path);
      if (!resolved.ok) return { status: "failed", safeCode: resolved.code, text: null };
      if (!resolved.value.withinWorkspace)
        return { status: "failed", safeCode: "outside_workspace", text: null };
      if (classifySensitiveRead({ absolutePath: resolved.value.absolutePath, isDirectory: false }))
        return { status: "failed", safeCode: "sensitive_path", text: null };

      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(resolved.value.absolutePath);
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error ? error.code : null;
        return {
          status: "failed",
          safeCode: code === "ENOENT" ? "not_found" : "invalid_path",
          text: null,
        };
      }
      if (info.isSymbolicLink()) return { status: "failed", safeCode: "symbolic_link", text: null };
      if (!info.isFile()) return { status: "failed", safeCode: "not_a_file", text: null };
      if (info.size > MAX_PDF_BYTES)
        return { status: "failed", safeCode: "pdf_too_large", text: null };

      let jsPdf: Promise<JsPdfText | null> | null = null;
      const loadJsPdf = (): Promise<JsPdfText | null> => {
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
      if (!range.ok) return { status: "failed", safeCode: range.code, text: null };
      const args = [
        ...(range.first === undefined ? [] : ["-f", String(range.first)]),
        ...(range.last === undefined ? [] : ["-l", String(range.last)]),
        "-layout",
        "-enc",
        "UTF-8",
        resolved.value.absolutePath,
        "-",
      ];
      let text: string | null = null;
      let failureCode = "pdf_extract_failed";
      try {
        const result = await run("pdftotext", args);
        if (result.code === 0) {
          text = result.stdout.trim();
        } else {
          // A missing binary and a damaged file both need the JS fallback: the
          // external tool is the fast path, not the only path.
          failureCode =
            result.stderr.trim().length > 0 ? "pdf_extract_failed" : "pdf_tool_unavailable";
        }
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error ? error.code : null;
        failureCode = code === "ENOENT" ? "pdf_tool_unavailable" : "pdf_extract_failed";
      }
      if (text === null) {
        const parsedPdf = await loadJsPdf();
        if (parsedPdf !== null) text = jsTextForRange(parsedPdf, range);
      }
      if (text === null) {
        return { status: "failed", safeCode: failureCode, text: null };
      }
      if (text.length === 0) {
        return {
          status: "failed",
          safeCode: "pdf_no_text",
          text: "read_pdf: no extractable text; the PDF may be scanned. OCR is not run automatically.",
        };
      }
      const bounded =
        text.length > OUTPUT_MAX_CHARS
          ? `${text.slice(0, OUTPUT_MAX_CHARS)}\n[text truncated at ${OUTPUT_MAX_CHARS} characters]`
          : text;
      return {
        status: "succeeded",
        text: [
          `read_pdf: ${resolved.value.absolutePath}`,
          `pages ${range.first ?? 1}-${range.last ?? pages ?? "end"} of ${pages ?? "unknown"}`,
          `bytes ${info.size}`,
          bounded,
        ].join("\n"),
      };
    },
  };
}

type ParsedArguments =
  | Readonly<{ ok: true; value: Readonly<{ path: string; pages?: string; info?: boolean }> }>
  | Readonly<{ ok: false; code: string }>;

function parseArguments(input: unknown): ParsedArguments {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return { ok: false, code: "invalid_arguments" };
  const record = input as Record<string, unknown>;
  const requested = record["path"];
  if (typeof requested !== "string" || requested.length === 0)
    return { ok: false, code: "invalid_arguments" };
  const pages = record["pages"];
  if (pages !== undefined && (typeof pages !== "string" || pages.length === 0))
    return { ok: false, code: "invalid_arguments" };
  const info = record["info"];
  if (info !== undefined && typeof info !== "boolean")
    return { ok: false, code: "invalid_arguments" };
  return {
    ok: true,
    value: {
      path: requested,
      ...(pages === undefined ? {} : { pages: pages as string }),
      ...(info === undefined ? {} : { info: info as boolean }),
    },
  };
}

function parsePageRange(
  raw: string | undefined,
  pages: number | null,
): Readonly<{ ok: true; first?: number; last?: number }> | Readonly<{ ok: false; code: string }> {
  if (raw === undefined || raw === "all") return { ok: true };
  const match = /^(\d+)(?:-(\d+))?$/.exec(raw.trim());
  if (match === null) return { ok: false, code: "invalid_pages" };
  const first = Number(match[1]);
  const last = match[2] === undefined ? first : Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first)
    return { ok: false, code: "invalid_pages" };
  if (pages !== null && last > pages) return { ok: false, code: "pages_out_of_range" };
  return { ok: true, first, last };
}

async function readPageCount(
  file: string,
  run: (command: string, args: readonly string[]) => Promise<PdfCommandResult>,
  loadJsPdf: () => Promise<JsPdfText | null>,
): Promise<number | null> {
  try {
    const result = await run("pdfinfo", [file]);
    if (result.code === 0) {
      const match = /^Pages:\s+(\d+)\s*$/m.exec(result.stdout);
      if (match !== null) {
        const pages = Number(match[1]);
        if (Number.isSafeInteger(pages) && pages > 0) return pages;
      }
    }
  } catch {
    // Fall through to the built-in parser.
  }
  const parsed = await loadJsPdf();
  return parsed?.pageCount ?? null;
}

function jsTextForRange(
  parsed: JsPdfText,
  range: Readonly<{ first?: number; last?: number }>,
): string {
  const first = range.first ?? 1;
  const last = range.last ?? parsed.pages.length;
  return parsed.pages
    .slice(first - 1, last)
    .join("\n\n")
    .trim();
}

function runPdfCommand(command: string, args: readonly string[]): Promise<PdfCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: "utf8", timeout: RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null) {
          if ("code" in error && typeof error.code === "number") {
            resolve({ code: error.code, stdout, stderr });
            return;
          }
          reject(error);
          return;
        }
        resolve({ code: 0, stdout, stderr });
      },
    );
  });
}
