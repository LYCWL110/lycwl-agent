import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { Attachment } from "../../src/domain/attachment/attachment.ts";
import type { InternalEvent } from "../../src/ports/event-log.ts";
import {
  attachmentAvailabilityWarnings,
  attachmentsFromEvents,
  checkAttachmentAvailability,
} from "../../src/services/attachments/attachment-availability.ts";

function attachment(file: string, bytes: number): Attachment {
  return {
    id: file,
    name: path.basename(file),
    path: file,
    mediaType: "text/plain",
    bytes,
    kind: "text",
    ownership: "original",
  };
}

describe("attachment availability", () => {
  it("reports missing and changed files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-availability-"));
    try {
      const present = path.join(root, "present.txt");
      const changed = path.join(root, "changed.txt");
      await writeFile(present, "ok", "utf8");
      await writeFile(changed, "changed content", "utf8");
      const result = await checkAttachmentAvailability([
        attachment(present, 2),
        attachment(changed, 2),
        attachment(path.join(root, "missing.txt"), 2),
      ]);
      assert.deepEqual(
        result.available.map((entry) => entry.name),
        ["present.txt"],
      );
      assert.deepEqual(
        result.changed.map((entry) => entry.name),
        ["changed.txt"],
      );
      assert.deepEqual(
        result.missing.map((entry) => entry.name),
        ["missing.txt"],
      );
      assert.match(attachmentAvailabilityWarnings(result).join("\n"), /missing\.txt/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("collects unique attachments from run_started events", () => {
    const file = "/workspace/a.txt";
    const event = {
      payload: {
        kind: "run_started",
        input: "task",
        attachments: [attachment(file, 2)],
      },
    } as unknown as InternalEvent;
    assert.deepEqual(
      attachmentsFromEvents([event, event]).map((entry) => entry.path),
      [file],
    );
  });
});
