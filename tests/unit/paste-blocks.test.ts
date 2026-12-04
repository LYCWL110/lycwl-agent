import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  expandPastedBlocks,
  pasteLabel,
  pasteLineCount,
  quoteShellPath,
  shouldFoldPaste,
} from "../../src/tui/paste-blocks.ts";

describe("pasted text blocks", () => {
  it("counts lines without treating a trailing newline as another line", () => {
    assert.equal(pasteLineCount("a\nb\n"), 2);
    assert.equal(pasteLineCount(""), 0);
    assert.equal(pasteLineCount("\n\n"), 0);
  });

  it("folds more than ten lines or more than eight hundred characters", () => {
    assert.equal(shouldFoldPaste(Array.from({ length: 10 }, () => "x").join("\n")), false);
    assert.equal(shouldFoldPaste(Array.from({ length: 11 }, () => "x").join("\n")), true);
    assert.equal(shouldFoldPaste("x".repeat(800)), false);
    assert.equal(shouldFoldPaste("x".repeat(801)), true);
  });

  it("quotes folder paths only when the shell needs it", () => {
    assert.equal(quoteShellPath("/workspace/docs"), "/workspace/docs");
    assert.equal(quoteShellPath("/workspace/a b"), "'/workspace/a b'");
    assert.equal(quoteShellPath("/workspace/it's"), "'/workspace/it'\\''s'");
  });

  it("labels a block with its line count", () => {
    assert.equal(pasteLabel("a\nb\nc"), "[pasted 3 line(s)]");
  });

  it("restores blocks in order, including duplicate labels", () => {
    const blocks = [
      { label: "[pasted 2 line(s)]", text: "one\ntwo" },
      { label: "[pasted 2 line(s)]", text: "three\nfour" },
    ];
    assert.equal(
      expandPastedBlocks("read [pasted 2 line(s)] and [pasted 2 line(s)]", blocks),
      "read one\ntwo and three\nfour",
    );
  });

  it("leaves text unchanged when a block label was deleted", () => {
    assert.equal(
      expandPastedBlocks("plain text", [{ label: "[pasted 2 line(s)]", text: "a\nb" }]),
      "plain text",
    );
  });
});
