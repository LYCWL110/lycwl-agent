import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { extractMentionPaths, removeMentionPaths } from "../../src/tui/attachment-mentions.ts";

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
});
