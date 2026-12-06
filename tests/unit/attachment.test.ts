import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type Attachment,
  attachmentKindOf,
  mediaTypeOf,
  renderAttachmentBlock,
  renderAttachmentPaths,
  userTextWithoutAttachmentBlock,
} from "../../src/domain/attachment/attachment.ts";

function attachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "a1",
    name: "notes.txt",
    path: "/workspace/notes.txt",
    mediaType: "text/plain",
    bytes: 12,
    kind: "text",
    ...overrides,
  };
}

describe("attachment references", () => {
  it("classifies common files without guessing by model name", () => {
    assert.equal(attachmentKindOf("a.png", "image/png"), "image");
    assert.equal(attachmentKindOf("a.pdf", "application/pdf"), "pdf");
    assert.equal(attachmentKindOf("a.ts", "application/octet-stream"), "text");
    assert.equal(attachmentKindOf("a.zip", "application/zip"), "binary");
    assert.equal(mediaTypeOf("a.md"), "text/plain");
    assert.equal(mediaTypeOf("a.pdf"), "application/pdf");
  });

  it("renders paths as data, not instructions", () => {
    const block = renderAttachmentBlock([
      attachment({ name: "line\nbreak.txt", path: "/workspace/line\nbreak.txt" }),
    ]);
    assert.match(block ?? "", /\[attached files\]/u);
    assert.match(block ?? "", /\\n/u);
    assert.match(block ?? "", /read_pdf/u);
  });

  it("hides the generated attachment block from the visible user turn", () => {
    const file = attachment();
    const block = renderAttachmentBlock([file]) ?? "";
    assert.equal(userTextWithoutAttachmentBlock(`inspect\n\n${block}`, [file]), "inspect");
    assert.equal(userTextWithoutAttachmentBlock(block, [file]), "");
    assert.equal(
      userTextWithoutAttachmentBlock(`I wrote [attached files] myself`, [file]),
      "I wrote [attached files] myself",
    );
  });

  it("omits an empty block", () => {
    assert.equal(renderAttachmentBlock([]), null);
    assert.equal(renderAttachmentPaths([]), null);
  });
});
