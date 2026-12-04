import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { completeWithBoundedRetries } from "../../src/application/coordinator/model-attempts.ts";
import type {
  ProviderCompletion,
  ProviderConversationItem,
  ProviderRequest,
} from "../../src/ports/model-provider.ts";

describe("model attachment fallback", () => {
  it("retries once without native attachments after an attachment rejection", async () => {
    const requests: ProviderRequest[] = [];
    const provider = {
      async complete(request: ProviderRequest): Promise<ProviderCompletion> {
        requests.push(request);
        return requests.length === 1
          ? { kind: "invalid_response", safeCode: "test_attachment_rejected" }
          : { kind: "completed", toolCalls: [], text: "ok" };
      },
    };
    const outcome = await completeWithBoundedRetries(
      {
        provider,
        sleep: async () => undefined,
        onRequestStarted: async () => ({ ok: true }),
        onRetryScheduled: async () => undefined,
      },
      "request-1",
      [
        {
          kind: "user",
          text: "read it",
          images: [{ mediaType: "image/png", base64: "AAAA" }],
          documents: [{ name: "a.pdf", mediaType: "application/pdf", base64: "JVBERi0=" }],
        } satisfies ProviderConversationItem,
      ],
    );
    assert.equal(outcome.kind, "completed");
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.attemptNo, 2);
    assert.equal(requests[1]?.conversation[0]?.kind, "user");
    const second = requests[1]?.conversation[0];
    assert.equal(second?.kind === "user" ? second.images : "missing", undefined);
    assert.equal(second?.kind === "user" ? second.documents : "missing", undefined);
  });

  it("does not treat an authentication failure as an attachment error", async () => {
    let calls = 0;
    const outcome = await completeWithBoundedRetries(
      {
        provider: {
          async complete() {
            calls += 1;
            return { kind: "authentication_failure", safeCode: "test_unauthorized" };
          },
        },
        sleep: async () => undefined,
        onRequestStarted: async () => ({ ok: true }),
        onRetryScheduled: async () => undefined,
      },
      "request-1",
      [{ kind: "user", text: "read it" }],
    );
    assert.equal(outcome.kind, "authentication_failure");
    assert.equal(calls, 1);
  });

  it("does not downgrade after emitting response text", async () => {
    let calls = 0;
    const outcome = await completeWithBoundedRetries(
      {
        provider: {
          async complete() {
            throw new Error("expected streaming");
          },
          async stream(_request, onDelta) {
            calls += 1;
            onDelta({ kind: "text", text: "started" });
            return { kind: "invalid_response", safeCode: "test_attachment_rejected" };
          },
        },
        onDelta: () => undefined,
        sleep: async () => undefined,
        onRequestStarted: async () => ({ ok: true }),
        onRetryScheduled: async () => undefined,
      },
      "request-1",
      [{ kind: "user", text: "inspect", images: [{ mediaType: "image/png", base64: "AAAA" }] }],
    );
    assert.deepEqual(outcome, { kind: "invalid_response", safeCode: "test_attachment_rejected" });
    assert.equal(calls, 1);
  });
});
