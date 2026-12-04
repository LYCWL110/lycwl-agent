import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { createReadPdfTool } from "../../src/adapters/tools/pdf-tool.ts";

const execute = promisify(execFile);
const repository = path.resolve(import.meta.dirname, "../..");
const fixture = "tests/fixtures/attachments/sample.pdf";

async function hasTool(command: string): Promise<boolean> {
  try {
    await execute(command, ["-v"], { timeout: 5_000 });
    return true;
  } catch (error) {
    return (error as { code?: number }).code === 0;
  }
}

describe("read_pdf with a real PDF", () => {
  it("renders one page as a PNG for a vision-capable model", async (context) => {
    if (!(await hasTool("pdftoppm"))) {
      context.skip("pdftoppm is not installed");
      return;
    }
    const tool = createReadPdfTool({ workspaceRoot: repository, imageInputSupported: true });
    const result = await tool.execute({
      toolCallId: "pdf-render",
      toolName: "read_pdf",
      arguments: { path: fixture, renderPage: 1 },
    });
    assert.equal(result.status, "succeeded");
    assert.equal(result.image?.mediaType, "image/png");
    const bytes = Buffer.from(result.image?.base64 ?? "", "base64");
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(Math.max(bytes.readUInt32BE(16), bytes.readUInt32BE(20)), 1600);
  });
  it("returns the page count and extracted text", async (context) => {
    if (!(await hasTool("pdftotext")) || !(await hasTool("pdfinfo"))) {
      context.skip("pdftotext/pdfinfo are not installed");
      return;
    }
    const tool = createReadPdfTool({ workspaceRoot: repository });
    const info = await tool.execute({
      toolCallId: "pdf-1",
      toolName: "read_pdf",
      arguments: { path: fixture, info: true },
    });
    assert.equal(info.status, "succeeded");
    assert.match(info.text ?? "", /pages 1/u);

    const text = await tool.execute({
      toolCallId: "pdf-2",
      toolName: "read_pdf",
      arguments: { path: fixture, pages: "1" },
    });
    assert.equal(text.status, "succeeded");
    assert.match(text.text ?? "", /Hello PDF fixture/u);
  });

  it("uses the built-in parser when the external tools are absent", async () => {
    const tool = createReadPdfTool({
      workspaceRoot: repository,
      run: async () => {
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      },
    });
    const info = await tool.execute({
      toolCallId: "pdf-3",
      toolName: "read_pdf",
      arguments: { path: fixture, info: true },
    });
    assert.equal(info.status, "succeeded");
    assert.match(info.text ?? "", /pages 1/u);

    const text = await tool.execute({
      toolCallId: "pdf-4",
      toolName: "read_pdf",
      arguments: { path: fixture, pages: "1" },
    });
    assert.equal(text.status, "succeeded");
    assert.match(text.text ?? "", /Hello PDF fixture/u);

    const beyond = await tool.execute({
      toolCallId: "pdf-5",
      toolName: "read_pdf",
      arguments: { path: fixture, pages: "2" },
    });
    assert.equal(beyond.status, "failed");
    assert.equal(beyond.safeCode, "pages_out_of_range");
  });
});
