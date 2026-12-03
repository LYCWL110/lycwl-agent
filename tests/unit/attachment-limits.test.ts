import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { attachmentLimitsFromEnvironment } from "../../src/bootstrap/attachment-limits.ts";
import { DEFAULT_ATTACHMENT_TTL_MS } from "../../src/bootstrap/attachment-store.ts";
import { DEFAULT_NATIVE_PDF_MAX_BYTES } from "../../src/domain/attachment/limits.ts";

describe("attachment limits", () => {
  it("uses defaults when the environment is empty or invalid", () => {
    const limits = attachmentLimitsFromEnvironment({
      LYCWL_ATTACHMENT_QUOTA_BYTES: "-1",
      LYCWL_ATTACHMENT_TTL_DAYS: "never",
      LYCWL_NATIVE_PDF_MAX_BYTES: "0",
    });
    assert.equal(limits.quotaBytes, undefined);
    assert.equal(limits.ttlMs, DEFAULT_ATTACHMENT_TTL_MS);
    assert.equal(limits.nativePdfMaxBytes, DEFAULT_NATIVE_PDF_MAX_BYTES);
  });

  it("accepts positive overrides", () => {
    const limits = attachmentLimitsFromEnvironment({
      LYCWL_ATTACHMENT_QUOTA_BYTES: "1048576",
      LYCWL_ATTACHMENT_TTL_DAYS: "2",
      LYCWL_NATIVE_PDF_MAX_BYTES: "4096",
    });
    assert.equal(limits.quotaBytes, 1_048_576);
    assert.equal(limits.ttlMs, 2 * 24 * 60 * 60 * 1000);
    assert.equal(limits.nativePdfMaxBytes, 4096);
  });
});
