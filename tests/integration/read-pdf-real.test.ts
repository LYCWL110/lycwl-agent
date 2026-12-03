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
});
