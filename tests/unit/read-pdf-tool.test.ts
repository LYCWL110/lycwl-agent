import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  createReadPdfTool,
  type PdfCommandResult,
  READ_PDF_DEFINITION,
} from "../../src/adapters/tools/pdf-tool.ts";
import {
  emptyOwnedKeyRegistry,
  registerOwnedKey,
} from "../../src/domain/security/owned-key-guard.ts";

function fakeRun(
  responses: Readonly<Record<string, PdfCommandResult>>,
): (command: string, args: readonly string[]) => Promise<PdfCommandResult> {
  return async (command) => {
    const response = responses[command];
    if (response === undefined) throw Object.assign(new Error("not found"), { code: "ENOENT" });
    return response;
  };
}

async function withWorkspace(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "lycwl-pdf-"));
  try {
    await writeFile(path.join(root, "doc.pdf"), "%PDF-1.4\n");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("read_pdf tool", () => {
  it("declines page rendering when the selected model does not declare image input", async () => {
    const tool = createReadPdfTool({ workspaceRoot: "/tmp", run: fakeRun({}) });
    const result = await tool.execute({
      toolCallId: "pdf-render-unsupported",
      toolName: "read_pdf",
      arguments: { path: "doc.pdf", renderPage: 1 },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.safeCode, "image_input_unavailable");
  });

  it("blocks a registered key in extracted PDF page text before rendering it", async () => {
    await withWorkspace(async (root) => {
      const key = "synthetic-fixture-key-not-a-live-credential";
      const registered = registerOwnedKey(emptyOwnedKeyRegistry(), {
        keyId: "fixture",
        value: key,
      });
      assert.ok(registered.ok);
      const tool = createReadPdfTool({
        workspaceRoot: root,
        imageInputSupported: true,
        ownedKeys: registered.registry,
        run: fakeRun({ pdftotext: { code: 0, stdout: key, stderr: "" } }),
      });
      const result = await tool.execute({
        toolCallId: "pdf-render-blocked",
        toolName: "read_pdf",
        arguments: { path: "doc.pdf", renderPage: 1 },
      });
      assert.equal(result.status, "failed");
      assert.equal(result.deliveryBlocked, "owned_key_detected");
      assert.equal(result.text, null);
    });
  });
  it("exposes only the read_pdf definition", () => {
    const tool = createReadPdfTool({ workspaceRoot: "/tmp", run: fakeRun({}) });
    assert.deepEqual(tool.getDefinition("read_pdf"), READ_PDF_DEFINITION);
    assert.equal(tool.getDefinition("read_file"), null);
  });

  it("extracts a page range", async () => {
    await withWorkspace(async (root) => {
      let received: readonly string[] = [];
      const tool = createReadPdfTool({
        workspaceRoot: root,
        run: async (command, args) => {
          if (command === "pdfinfo") return { code: 0, stdout: "Pages:         10\n", stderr: "" };
          received = args;
          return { code: 0, stdout: "page two\npage three\n", stderr: "" };
        },
      });
      const result = await tool.execute({
        toolCallId: "call-1",
        toolName: "read_pdf",
        arguments: { path: "doc.pdf", pages: "2-3" },
      });
      assert.equal(result.status, "succeeded");
      assert.match(result.text ?? "", /pages 2-3 of 10/u);
      assert.match(result.text ?? "", /page two/u);
      assert.deepEqual(received.slice(0, 4), ["-f", "2", "-l", "3"]);
    });
  });

  it("returns metadata without extracting text when info is true", async () => {
    await withWorkspace(async (root) => {
      let extracted = false;
      const tool = createReadPdfTool({
        workspaceRoot: root,
        run: async (command) => {
          if (command === "pdfinfo") return { code: 0, stdout: "Pages: 4\n", stderr: "" };
          extracted = true;
          return { code: 0, stdout: "text", stderr: "" };
        },
      });
      const result = await tool.execute({
        toolCallId: "call-2",
        toolName: "read_pdf",
        arguments: { path: "doc.pdf", info: true },
      });
      assert.equal(result.status, "succeeded");
      assert.match(result.text ?? "", /pages 4/u);
      assert.equal(extracted, false);
    });
  });

  it("rejects a path outside the workspace", async () => {
    await withWorkspace(async (root) => {
      const tool = createReadPdfTool({ workspaceRoot: root, run: fakeRun({}) });
      const result = await tool.execute({
        toolCallId: "call-3",
        toolName: "read_pdf",
        arguments: { path: "../outside.pdf" },
      });
      assert.equal(result.status, "failed");
      assert.equal(result.safeCode, "outside_workspace");
    });
  });

  it("rejects a page range past the end", async () => {
    await withWorkspace(async (root) => {
      const tool = createReadPdfTool({
        workspaceRoot: root,
        run: fakeRun({ pdfinfo: { code: 0, stdout: "Pages: 3\n", stderr: "" } }),
      });
      const result = await tool.execute({
        toolCallId: "call-4",
        toolName: "read_pdf",
        arguments: { path: "doc.pdf", pages: "4" },
      });
      assert.equal(result.status, "failed");
      assert.equal(result.safeCode, "pages_out_of_range");
    });
  });

  it("reports a scanned PDF without text", async () => {
    await withWorkspace(async (root) => {
      const tool = createReadPdfTool({
        workspaceRoot: root,
        run: fakeRun({
          pdfinfo: { code: 0, stdout: "Pages: 2\n", stderr: "" },
          pdftotext: { code: 0, stdout: "   \n", stderr: "" },
        }),
      });
      const result = await tool.execute({
        toolCallId: "call-5",
        toolName: "read_pdf",
        arguments: { path: "doc.pdf" },
      });
      assert.equal(result.status, "failed");
      assert.equal(result.safeCode, "pdf_no_text");
      assert.match(result.text ?? "", /OCR/u);
    });
  });

  it("runs OCR only when requested and passes the page range", async () => {
    await withWorkspace(async (root) => {
      let received: readonly number[] | null = null;
      const tool = createReadPdfTool({
        workspaceRoot: root,
        run: fakeRun({
          pdfinfo: { code: 0, stdout: "Pages: 2\n", stderr: "" },
          pdftotext: { code: 0, stdout: "   \n", stderr: "" },
        }),
        ocr: async (_file, first, last) => {
          received = [first, last];
          return "scanned page text";
        },
      });
      const result = await tool.execute({
        toolCallId: "call-ocr",
        toolName: "read_pdf",
        arguments: { path: "doc.pdf", pages: "2", ocr: true },
      });
      assert.equal(result.status, "succeeded");
      assert.deepEqual(received, [2, 2]);
      assert.match(result.text ?? "", /pages 2-2 of 2/u);
      assert.match(result.text ?? "", /method ocr/u);
      assert.match(result.text ?? "", /scanned page text/u);
    });
  });

  it("does not call OCR when a text layer exists", async () => {
    await withWorkspace(async (root) => {
      let called = false;
      const tool = createReadPdfTool({
        workspaceRoot: root,
        run: fakeRun({
          pdfinfo: { code: 0, stdout: "Pages: 1\n", stderr: "" },
          pdftotext: { code: 0, stdout: "real text", stderr: "" },
        }),
        ocr: async () => {
          called = true;
          return "ocr text";
        },
      });
      const result = await tool.execute({
        toolCallId: "call-ocr-skip",
        toolName: "read_pdf",
        arguments: { path: "doc.pdf", ocr: true },
      });
      assert.equal(result.status, "succeeded");
      assert.equal(called, false);
    });
  });

  it("reports OCR tools that are unavailable", async () => {
    await withWorkspace(async (root) => {
      const tool = createReadPdfTool({
        workspaceRoot: root,
        run: fakeRun({
          pdfinfo: { code: 0, stdout: "Pages: 1\n", stderr: "" },
          pdftotext: { code: 0, stdout: "", stderr: "" },
        }),
        ocr: async () => {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
      });
      const result = await tool.execute({
        toolCallId: "call-ocr-missing",
        toolName: "read_pdf",
        arguments: { path: "doc.pdf", ocr: true },
      });
      assert.equal(result.status, "failed");
      assert.equal(result.safeCode, "ocr_tool_unavailable");
    });
  });

  it("fails closed when pdftotext is unavailable", async () => {
    await withWorkspace(async (root) => {
      const tool = createReadPdfTool({
        workspaceRoot: root,
        run: async (command) => {
          if (command === "pdfinfo") throw Object.assign(new Error("missing"), { code: "ENOENT" });
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
      });
      const result = await tool.execute({
        toolCallId: "call-6",
        toolName: "read_pdf",
        arguments: { path: "doc.pdf" },
      });
      assert.equal(result.status, "failed");
      assert.equal(result.safeCode, "pdf_tool_unavailable");
    });
  });
});
