import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dragDropPath,
  dragDropPaths,
  editablePath,
  extractMentionPaths,
  removeMentionPaths,
} from "../../src/tui/attachment-mentions.ts";

describe("attachment mentions", () => {
  it("round trips editable paths and keeps surrounding text", () => {
    const paths = ["/tmp/我的 100%#?.txt", "C:\\src\\a b.cpp", "dir/a b.txt", 'dir/a" b.txt'];
    const draft = `检查 ${paths.map(editablePath).join(" ")} 和 @./b.txt`;
    assert.deepEqual(extractMentionPaths(draft), [...paths, "./b.txt"]);
    assert.equal(removeMentionPaths(draft), "检查 和");
    assert.deepEqual(extractMentionPaths(removeMentionPaths(draft, paths[0])), [
      ...paths.slice(1),
      "./b.txt",
    ]);
    assert.deepEqual(extractMentionPaths("file://server/a.txt file:///bad%ZZ"), []);
  });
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

  it("collects multiple dragged paths, one per line or shell-worded", () => {
    assert.deepEqual(dragDropPaths('file:///home/me/a%20b.txt\n"/home/me/c.txt"'), [
      "/home/me/a b.txt",
      "/home/me/c.txt",
    ]);
    assert.deepEqual(dragDropPaths("'/home/me/a b.txt' /home/me/c.txt"), [
      "/home/me/a b.txt",
      "/home/me/c.txt",
    ]);
    assert.deepEqual(dragDropPaths('"/home/me/a b.txt" "/home/me/c d.txt"'), [
      "/home/me/a b.txt",
      "/home/me/c d.txt",
    ]);
    assert.equal(dragDropPaths("one /home/me/a.txt"), null);
  });

  it("splits adjacent paths and keeps spaces and Windows separators", () => {
    assert.deepEqual(dragDropPaths("/tmp/a\\ b.txt /tmp/c.txt"), ["/tmp/a b.txt", "/tmp/c.txt"]);
    assert.deepEqual(dragDropPaths("/tmp/a.txt /tmp/b.txt"), ["/tmp/a.txt", "/tmp/b.txt"]);
    assert.deepEqual(dragDropPaths("/tmp/a b.txt"), ["/tmp/a b.txt"]);
    assert.deepEqual(dragDropPaths("file:///tmp/a%20b.txt file:///tmp/c.txt"), [
      "/tmp/a b.txt",
      "/tmp/c.txt",
    ]);
    assert.equal(dragDropPaths("file:///tmp/a.txt file://remote/b.txt"), null);
    assert.deepEqual(dragDropPaths('"C:\\Users\\a b.txt" "D:\\docs\\c.txt"'), [
      "C:\\Users\\a b.txt",
      "D:\\docs\\c.txt",
    ]);
  });

  it("turns a single quoted path into a path", () => {
    assert.equal(dragDropPath('"C:\\work\\docs\\"'), "C:\\work\\docs\\");
    assert.equal(dragDropPath("file:///tmp/O'Brien.txt"), "/tmp/O'Brien.txt");
    assert.equal(dragDropPath('"C:\\Users\\me\\我的 文件.docx"'), "C:\\Users\\me\\我的 文件.docx");
    assert.equal(dragDropPath("'/home/me/notes.txt'"), "/home/me/notes.txt");
  });

  it("leaves ambiguous pastes and remote file URIs as text", () => {
    assert.equal(dragDropPath("hello\\nworld"), null);
    assert.equal(dragDropPath("\\d+"), null);
    assert.equal(dragDropPath("src\\a.ts"), "src\\a.ts");
    assert.equal(dragDropPath("hello world"), null);
    assert.equal(dragDropPath("https://example.test/source.ts"), null);
    assert.equal(dragDropPath('"hello"'), null);
    assert.equal(dragDropPath("file://server/share/a.txt"), null);
    assert.equal(dragDropPath("file:///bad%ZZ"), null);
  });
});
