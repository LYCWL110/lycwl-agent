import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createAttachmentStore } from "../../src/bootstrap/attachment-store.ts";

describe("attachment store", () => {
  it("references an existing workspace file without copying it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const source = path.join(root, "notes.txt");
      await writeFile(source, "hello", "utf8");
      const store = createAttachmentStore({ workspaceRoot: root });
      const attachment = await store.fromPath("notes.txt", "session-1");
      assert.equal(attachment.path, source);
      assert.equal(attachment.kind, "text");
      assert.equal(attachment.bytes, 5);
      assert.equal(await readFile(attachment.path, "utf8"), "hello");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stores an upload under the workspace attachment directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root });
      const attachment = await store.upload(
        {
          name: "../../notes.txt",
          mediaType: "text/plain",
          base64: Buffer.from("uploaded", "utf8").toString("base64"),
        },
        "session-1",
      );
      assert.match(attachment.path, /\.lycwl[\\/]attachments[\\/]session-1[\\/]/u);
      assert.equal(attachment.name, "notes.txt");
      assert.equal(await readFile(attachment.path, "utf8"), "uploaded");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it(
    "refuses a symlinked attachment directory",
    { skip: process.platform === "win32" },
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
      const outside = await mkdtemp(path.join(tmpdir(), "lycwl-outside-"));
      try {
        await symlink(outside, path.join(root, ".lycwl"));
        const store = createAttachmentStore({ workspaceRoot: root });
        await assert.rejects(
          store.upload(
            {
              name: "notes.txt",
              mediaType: "text/plain",
              base64: Buffer.from("x", "utf8").toString("base64"),
            },
            "session-1",
          ),
          { code: "unsafe_storage" },
        );
      } finally {
        await rm(root, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  it("refuses a path outside the workspace", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root });
      await assert.rejects(store.fromPath("../outside.txt", "session-1"), {
        code: "outside_workspace",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
