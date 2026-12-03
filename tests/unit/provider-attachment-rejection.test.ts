import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyAttachmentRejection } from "../../src/adapters/providers/provider-response.ts";

describe("attachment rejection classification", () => {
  it("recognizes a media-specific 400 response", () => {
    const result = classifyAttachmentRejection(
      400,
      '{"error":{"message":"image input is not supported by this model"}}',
      "test",
    );
    assert.equal(result?.kind, "invalid_response");
    assert.equal(
      result?.kind === "invalid_response" ? result.safeCode : "",
      "test_attachment_rejected",
    );
  });

  it("does not classify authentication or unrelated 400 errors", () => {
    assert.equal(classifyAttachmentRejection(401, "image unsupported", "test"), null);
    assert.equal(
      classifyAttachmentRejection(400, '{"error":{"message":"unknown tool schema"}}', "test"),
      null,
    );
  });
});
