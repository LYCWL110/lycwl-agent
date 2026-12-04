import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Attachment } from "../../src/domain/attachment/attachment.ts";
import {
  LONG_MESSAGE_LIMIT_BYTES,
  prepareLongMessage,
} from "../../src/services/attachments/long-message.ts";

const attachment: Attachment = {
  id: "long-1",
  name: "message-1.txt",
  path: "/workspace/.lycwl/attachments/s/message-1.txt",
  mediaType: "text/plain",
  bytes: LONG_MESSAGE_LIMIT_BYTES + 1,
  kind: "text",
};

describe("long message attachment", () => {
  it("leaves ordinary text untouched", async () => {
    const result = await prepareLongMessage("short", async () => attachment, "s");
    assert.deepEqual(result, { text: "short" });
  });

  it("stores text over the limit and replaces it with a pointer", async () => {
    let uploaded = "";
    const result = await prepareLongMessage(
      "x".repeat(LONG_MESSAGE_LIMIT_BYTES + 1),
      async (request) => {
        uploaded = Buffer.from(request.base64, "base64").toString("utf8");
        return attachment;
      },
      "s",
    );
    assert.equal(uploaded.length, LONG_MESSAGE_LIMIT_BYTES + 1);
    assert.equal(result.attachment, attachment);
    assert.match(result.text, /message-1\.txt/u);
  });

  it("keeps the text when no upload service is available", async () => {
    const text = "x".repeat(LONG_MESSAGE_LIMIT_BYTES + 1);
    assert.deepEqual(await prepareLongMessage(text, undefined, "s"), { text });
  });
});
