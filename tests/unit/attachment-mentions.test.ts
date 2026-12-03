import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dragDropPath,
  extractMentionPaths,
  removeMentionPaths,
} from "../../src/tui/attachment-mentions.ts";

describe("attachment mentions", () => {
  it("extracts quoted and unquoted path mentions", () => {
    assert.deepEqual(extractMentionPaths('read @src/a.ts and @"dir with space/b.txt"'), [
      "src/a.ts",
      "dir with space/b.txt",
    ]);
  });

  it("does not treat an email or bare handle as a path", () => {
    assert.deepEqual(extractMentionPaths("mail me at user@example.com or @someone"), []);
  });

  it("removes only path mentions from the task text", () => {
    assert.equal(removeMentionPaths("read @src/a.ts and @someone"), "read and @someone");
  });

  it("turns a dropped file URI into a path", () => {
    assert.equal(dragDropPath("file:///home/me/a%20b.txt"), "/home/me/a b.txt");
    assert.equal(dragDropPath("file:///C:/Users/me/report.pdf"), "C:\\Users\\me\\report.pdf");
  });

  it("turns a single quoted path into a path", () => {
    assert.equal(dragDropPath('"C:\\Users\\me\\我的 文件.docx"'), "C:\\Users\\me\\我的 文件.docx");
    assert.equal(dragDropPath("'/home/me/notes.txt'"), "/home/me/notes.txt");
  });

  it("leaves ambiguous pastes and remote file URIs as text", () => {
    assert.equal(dragDropPath("hello world"), null);
    assert.equal(dragDropPath('"hello"'), null);
    assert.equal(dragDropPath("file://server/share/a.txt"), null);
    assert.equal(dragDropPath("file:///bad%ZZ"), null);
  });
});
