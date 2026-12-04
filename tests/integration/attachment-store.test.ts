import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createReadDocumentTool } from "../../src/adapters/tools/document-tool.ts";
import { createReadPdfTool } from "../../src/adapters/tools/pdf-tool.ts";
import {
  createAttachmentStore,
  deleteSessionAttachments,
} from "../../src/bootstrap/attachment-store.ts";

describe("attachment store", () => {
  it("discards only the final draft reference to a locally created file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root });
      await writeFile(path.join(root, "original.txt"), "original");
      const original = await store.fromPath("original.txt", "session-1");
      assert.equal(store.trackDraft(original), undefined);
      const upload = { name: "upload.txt", mediaType: "text/plain", base64: "YQ==" };
      const file = await store.upload(upload, "session-1");
      const earlierProcess = createAttachmentStore({ workspaceRoot: root });
      assert.equal(
        earlierProcess.trackDraft(await earlierProcess.fromPath(file.path, "session-1")),
        undefined,
      );
      const first = store.trackDraft(file);
      const second = store.trackDraft(await store.fromPath(file.path, "session-1"));
      assert.ok(first && second && first !== second);
      await store.discardDrafts("session-2", [second]);
      await store.discardDrafts("session-1", [first]);
      assert.equal(await readFile(file.path, "utf8"), "a");

      const sent = await store.upload(upload, "session-1");
      const sentRef = store.trackDraft(sent);
      assert.ok(sentRef);
      const submit = store.reserveSubmission([sent]);
      assert.ok(submit);
      await submit(true);
      const rejected = await store.upload(upload, "session-1");
      const rejectedRef = store.trackDraft(rejected);
      assert.ok(rejectedRef);
      const finishRejected = store.reserveSubmission([rejected]);
      assert.ok(finishRejected);
      await store.discardDrafts("session-1", [rejectedRef]);
      assert.equal(await readFile(rejected.path, "utf8"), "a");
      await finishRejected(false);
      assert.equal(existsSync(rejected.path), false);
      const restored = await store.upload(upload, "session-1");
      const restoredRef = store.trackDraft(restored);
      assert.ok(restoredRef);
      store.preserveHistory("session-1", [{ ...restored }]);
      await store.discardDrafts("session-1", [second, sentRef, restoredRef]);
      assert.equal(existsSync(file.path), false);
      assert.equal(await readFile(sent.path, "utf8"), "a");
      assert.equal(await readFile(restored.path, "utf8"), "a");
      assert.equal(await readFile(original.path, "utf8"), "original");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves a replacement file intact when discarding a draft", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root });
      const attachment = await store.upload(
        { name: "notes.txt", mediaType: "text/plain", base64: "YQ==" },
        "session-1",
      );
      const ref = store.trackDraft(attachment);
      assert.ok(ref);
      await writeFile(attachment.path, "replacement");
      await store.discardDrafts("session-1", [ref]);
      assert.equal(await readFile(attachment.path, "utf8"), "replacement");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("references a workspace folder as a path block instead of copying it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      await mkdir(path.join(root, "notes"));
      const store = createAttachmentStore({ workspaceRoot: root });
      const attachment = await store.fromPath("notes", "session-1");
      assert.equal(attachment.kind, "folder");
      assert.equal(attachment.bytes, 0);
      assert.equal(attachment.path, path.join(root, "notes"));
      assert.equal(attachment.ownership, "original");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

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

  it("stores a raw request body through the streaming path", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root });
      assert.ok(store.uploadStream !== undefined);
      const attachment = await store.uploadStream(
        {
          name: "../report.txt",
          mediaType: "text/plain",
          stream: (async function* () {
            yield Buffer.from("hello ");
            yield Buffer.from("world");
          })(),
        },
        "session-1",
      );
      assert.equal(attachment.name, "report.txt");
      assert.equal(attachment.bytes, 11);
      assert.equal(attachment.ownership, "managed");
      assert.equal(await readFile(attachment.path, "utf8"), "hello world");
      const names = await readdir(path.dirname(attachment.path));
      assert.equal(
        names.some((name) => name.endsWith(".part")),
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a managed attachment's declared MIME and refuses a different session", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root });
      const attachment = await store.upload(
        { name: "untitled", mediaType: "image/png", base64: "UE5H" },
        "session-1",
      );
      const resolved = await store.fromPath(attachment.path, "session-1");
      assert.equal(resolved, attachment);
      assert.equal(resolved.mediaType, "image/png");
      assert.equal((await store.readBytes(resolved, 8)).toString(), "PNG");
      await assert.rejects(store.fromPath(attachment.path, "session-2"), /different session/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("accepts a resumable chunked upload and writes it at exact offsets", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root });
      assert.ok(store.openUpload !== undefined);
      const opened = await store.openUpload(
        { name: "chunked.txt", mediaType: "text/plain", size: 11 },
        "session-1",
      );
      assert.equal(opened.received, 0);
      assert.ok(store.writeUpload !== undefined);
      const first = await store.writeUpload(opened.uploadId, 0, Buffer.from("hello "), "session-1");
      assert.equal(first.received, 6);
      await assert.rejects(store.writeUpload(opened.uploadId, 0, Buffer.from("bad"), "session-1"), {
        code: "upload_offset",
      });
      assert.ok(store.closeUpload !== undefined);
      await assert.rejects(store.closeUpload(opened.uploadId, "session-1"), {
        code: "upload_incomplete",
      });
      const second = await store.writeUpload(opened.uploadId, 6, Buffer.from("world"), "session-1");
      assert.equal(second.received, 11);
      const attachment = await store.closeUpload(opened.uploadId, "session-1");
      assert.equal(attachment.name, "chunked.txt");
      assert.equal(attachment.bytes, 11);
      assert.equal(await readFile(attachment.path, "utf8"), "hello world");
      const names = await readdir(path.dirname(attachment.path));
      assert.equal(
        names.some((name) => name.endsWith(".part")),
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cancels a chunked upload and removes its temporary file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root });
      assert.ok(store.openUpload !== undefined && store.cancelUpload !== undefined);
      const opened = await store.openUpload(
        { name: "cancel.txt", mediaType: "text/plain", size: 5 },
        "session-1",
      );
      await store.writeUpload(opened.uploadId, 0, Buffer.from("ab"), "session-1");
      await store.cancelUpload(opened.uploadId, "session-1");
      const directory = path.join(root, ".lycwl", "attachments", "session-1");
      assert.deepEqual(await readdir(directory).catch(() => []), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("aborts a stream that exceeds the quota and removes the partial file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root, quotaBytes: 4 });
      assert.ok(store.uploadStream !== undefined);
      await assert.rejects(
        store.uploadStream(
          {
            name: "notes.txt",
            mediaType: "text/plain",
            stream: (async function* () {
              yield Buffer.from("abc");
              yield Buffer.from("de");
            })(),
          },
          "session-1",
        ),
        { code: "attachment_quota_exceeded" },
      );
      const directory = path.join(root, ".lycwl", "attachments", "session-1");
      assert.deepEqual(await readdir(directory).catch(() => []), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an empty stream without leaving a file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root });
      assert.ok(store.uploadStream !== undefined);
      await assert.rejects(
        store.uploadStream(
          {
            name: "notes.txt",
            mediaType: "text/plain",
            stream: (async function* () {
              // Empty body.
            })(),
          },
          "session-1",
        ),
        { code: "invalid_attachment" },
      );
      const directory = path.join(root, ".lycwl", "attachments", "session-1");
      assert.deepEqual(await readdir(directory).catch(() => []), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("copies an external path into managed storage without touching the source", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    const outside = await mkdtemp(path.join(tmpdir(), "lycwl-outside-"));
    try {
      const source = path.join(outside, "外部 报告.txt");
      await writeFile(source, "external contents", "utf8");
      const store = createAttachmentStore({ workspaceRoot: root });
      assert.ok(store.importCopy !== undefined);
      const attachment = await store.importCopy(source, "session-1");
      assert.equal(attachment.name, "外部 报告.txt");
      assert.equal(attachment.ownership, "managed");
      assert.equal(attachment.sessionId, "session-1");
      assert.match(attachment.path, /\.lycwl[\\/]attachments[\\/]session-1[\\/]/u);
      assert.equal(await readFile(attachment.path, "utf8"), "external contents");
      assert.equal(await readFile(source, "utf8"), "external contents");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it(
    "refuses to copy a symlinked external path",
    { skip: process.platform === "win32" },
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
      const outside = await mkdtemp(path.join(tmpdir(), "lycwl-outside-"));
      try {
        const target = path.join(outside, "target.txt");
        const link = path.join(outside, "link.txt");
        await writeFile(target, "target", "utf8");
        await symlink(target, link);
        const store = createAttachmentStore({ workspaceRoot: root });
        assert.ok(store.importCopy !== undefined);
        await assert.rejects(store.importCopy(link, "session-1"), { code: "symbolic_link" });
      } finally {
        await rm(root, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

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

  it("enforces the managed storage quota", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const store = createAttachmentStore({ workspaceRoot: root, quotaBytes: 4 });
      await assert.rejects(
        store.upload(
          {
            name: "notes.txt",
            mediaType: "text/plain",
            base64: Buffer.from("hello", "utf8").toString("base64"),
          },
          "session-1",
        ),
        { code: "attachment_quota_exceeded" },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prunes managed copies older than the TTL on the next upload", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const uploadedAt = Date.now();
      const firstStore = createAttachmentStore({
        workspaceRoot: root,
        ttlMs: 1_000,
        now: () => uploadedAt,
      });
      const first = await firstStore.upload(
        {
          name: "old.txt",
          mediaType: "text/plain",
          base64: Buffer.from("old", "utf8").toString("base64"),
        },
        "session-1",
      );
      const laterStore = createAttachmentStore({
        workspaceRoot: root,
        ttlMs: 1_000,
        now: () => uploadedAt + 2_000,
      });
      await laterStore.upload(
        {
          name: "new.txt",
          mediaType: "text/plain",
          base64: Buffer.from("new", "utf8").toString("base64"),
        },
        "session-1",
      );
      assert.equal(existsSync(first.path), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans managed copies on session delete but keeps the original", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attach-"));
    try {
      const source = path.join(root, "original.txt");
      await writeFile(source, "original", "utf8");
      const store = createAttachmentStore({ workspaceRoot: root });
      const uploaded = await store.upload(
        {
          name: "copy.txt",
          mediaType: "text/plain",
          base64: Buffer.from("copy", "utf8").toString("base64"),
        },
        "session-1",
      );
      await deleteSessionAttachments(root, "session-1");
      assert.equal(existsSync(uploaded.path), false);
      assert.equal(await readFile(source, "utf8"), "original");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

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

  it("refuses directory aliases that resolve outside the workspace or into protected paths", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "lycwl-attachment-boundary-"));
    try {
      const root = path.join(base, "workspace");
      const outside = path.join(base, "outside");
      const protectedDirectory = path.join(root, ".git");
      await mkdir(protectedDirectory, { recursive: true });
      await mkdir(outside);
      await writeFile(path.join(outside, "sample.pdf"), "fixture");
      await writeFile(path.join(outside, "sample.zip"), "fixture");
      await writeFile(path.join(protectedDirectory, "sample.txt"), "fixture");
      await symlink(outside, path.join(root, "external"), "junction");
      await symlink(protectedDirectory, path.join(root, "internal"), "junction");
      const store = createAttachmentStore({ workspaceRoot: root });
      await assert.rejects(store.fromPath("external/sample.pdf", "session-1"), {
        code: "symbolic_link",
      });
      await assert.rejects(store.fromPath("internal/sample.txt", "session-1"), {
        code: "invalid_path",
      });
      const tools = [
        [
          "read_pdf",
          "external/sample.pdf",
          createReadPdfTool({
            workspaceRoot: root,
            run: async () => assert.fail("denied files must not reach a subprocess"),
          }),
        ],
        ["read_document", "external/sample.zip", createReadDocumentTool({ workspaceRoot: root })],
      ] as const;
      for (const [toolName, requested, tool] of tools) {
        const result = await tool.execute({
          toolCallId: "denied",
          toolName,
          arguments: { path: requested },
        });
        assert.equal(result.status, "failed");
        assert.equal(result.safeCode, "symbolic_link");
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("does not deliver bytes from a different ordinary file substituted after inspection", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-attachment-version-"));
    try {
      const file = path.join(root, "report.pdf");
      await writeFile(file, "original");
      const store = createAttachmentStore({ workspaceRoot: root });
      const attachment = await store.fromPath("report.pdf", "session-1");
      assert.equal((await store.readBytes(attachment, 1024)).toString(), "original");
      await rename(file, path.join(root, "old.pdf"));
      await writeFile(file, "replaced");
      await assert.rejects(store.readBytes(attachment, 1024), { code: "file_changed" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
