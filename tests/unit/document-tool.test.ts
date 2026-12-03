import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  createReadDocumentTool,
  findDocumentReader,
  READ_DOCUMENT_DEFINITION,
} from "../../src/adapters/tools/document-tool.ts";
import { buildZip } from "../fakes/zip-builder.ts";

async function withDocument(
  name: string,
  bytes: Buffer,
  run: (tool: ReturnType<typeof createReadDocumentTool>, file: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "lycwl-document-"));
  try {
    const file = path.join(root, name);
    await writeFile(file, bytes);
    await run(createReadDocumentTool({ workspaceRoot: root }), name);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("read_document tool", () => {
  it("exposes only its own definition and matches readers by extension", () => {
    const tool = createReadDocumentTool({ workspaceRoot: "/tmp" });
    assert.deepEqual(tool.getDefinition("read_document"), READ_DOCUMENT_DEFINITION);
    assert.equal(tool.getDefinition("read_file"), null);
    assert.equal(findDocumentReader("report.docx", "")?.id, "docx");
    assert.equal(findDocumentReader("book.XLSX", "")?.id, "xlsx");
  });

  it("extracts paragraphs from a DOCX document", async () => {
    const docx = buildZip({
      "word/document.xml": [
        "<w:document><w:body>",
        "<w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>世界</w:t></w:r></w:p>",
        "<w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p>",
        "</w:body></w:document>",
      ].join(""),
    });
    await withDocument("report.docx", docx, async (tool) => {
      const result = await tool.execute({
        toolCallId: "doc-1",
        toolName: "read_document",
        arguments: { path: "report.docx" },
      });
      assert.equal(result.status, "succeeded");
      assert.match(result.text ?? "", /format docx/u);
      assert.match(result.text ?? "", /Hello 世界\nSecond paragraph/u);
    });
  });

  it("extracts shared strings and rows from an XLSX workbook", async () => {
    const xlsx = buildZip({
      "xl/sharedStrings.xml": "<sst><si><t>Name</t></si><si><t>Alice</t></si></sst>",
      "xl/worksheets/sheet1.xml": [
        "<worksheet><sheetData>",
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>',
        '<row r="2"><c r="A2"><v>42</v></c></row>',
        "</sheetData></worksheet>",
      ].join(""),
    });
    await withDocument("book.xlsx", xlsx, async (tool) => {
      const result = await tool.execute({
        toolCallId: "doc-2",
        toolName: "read_document",
        arguments: { path: "book.xlsx" },
      });
      assert.equal(result.status, "succeeded");
      assert.match(result.text ?? "", /--- sheet 1 ---\nName\tAlice\n42/u);
    });
  });

  it("labels slides in presentation order", async () => {
    const pptx = buildZip({
      "ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>Second slide</a:t></a:r></a:p></p:sld>",
      "ppt/slides/slide1.xml": "<p:sld><a:p><a:r><a:t>First slide</a:t></a:r></a:p></p:sld>",
    });
    await withDocument("deck.pptx", pptx, async (tool) => {
      const result = await tool.execute({
        toolCallId: "doc-3",
        toolName: "read_document",
        arguments: { path: "deck.pptx" },
      });
      assert.equal(result.status, "succeeded");
      const text = result.text ?? "";
      assert.match(text, /--- slide 1 ---\nFirst slide/u);
      assert.ok(text.indexOf("First slide") < text.indexOf("Second slide"));
    });
  });

  it("lists ZIP entries and reads one on request", async () => {
    const zip = buildZip({ "notes.txt": "hello zip", "dir/data.txt": "nested" });
    await withDocument("bundle.zip", zip, async (tool) => {
      const listing = await tool.execute({
        toolCallId: "doc-4",
        toolName: "read_document",
        arguments: { path: "bundle.zip" },
      });
      assert.equal(listing.status, "succeeded");
      assert.match(listing.text ?? "", /notes\.txt\t9 B/u);
      assert.match(listing.text ?? "", /dir\/data\.txt\t6 B/u);

      const entry = await tool.execute({
        toolCallId: "doc-5",
        toolName: "read_document",
        arguments: { path: "bundle.zip", entry: "notes.txt" },
      });
      assert.equal(entry.status, "succeeded");
      assert.match(entry.text ?? "", /hello zip/u);
    });
  });

  it("reports unsupported formats and missing entries without text", async () => {
    await withDocument("raw.bin", Buffer.from("not a document"), async (tool) => {
      const unsupported = await tool.execute({
        toolCallId: "doc-6",
        toolName: "read_document",
        arguments: { path: "raw.bin" },
      });
      assert.equal(unsupported.status, "failed");
      assert.equal(unsupported.safeCode, "unsupported_document_format");

      const missing = await tool.execute({
        toolCallId: "doc-7",
        toolName: "read_document",
        arguments: { path: "raw.bin", entry: "x" },
      });
      assert.equal(missing.status, "failed");
      assert.equal(missing.safeCode, "unsupported_document_format");
    });
    await withDocument("bundle.zip", buildZip({ "a.txt": "a" }), async (tool) => {
      const missing = await tool.execute({
        toolCallId: "doc-8",
        toolName: "read_document",
        arguments: { path: "bundle.zip", entry: "missing.txt" },
      });
      assert.equal(missing.status, "failed");
      assert.equal(missing.safeCode, "archive_entry_unreadable");
    });
  });

  it("rejects paths outside the workspace", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-document-"));
    try {
      const tool = createReadDocumentTool({ workspaceRoot: root });
      const result = await tool.execute({
        toolCallId: "doc-9",
        toolName: "read_document",
        arguments: { path: "../outside.docx" },
      });
      assert.equal(result.status, "failed");
      assert.equal(result.safeCode, "outside_workspace");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
