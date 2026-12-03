import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isInternalEvent } from "../../src/adapters/persistence/internal-event-validation.ts";

function runStarted(payload: unknown): unknown {
  return {
    schemaVersion: 1,
    eventId: "event-1",
    sessionId: "session-1",
    runId: "run-1",
    seq: 1,
    timestampUtc: "2026-12-03T00:00:00.000Z",
    type: "run_started",
    correlationId: "correlation-1",
    causationId: null,
    previousEventId: null,
    previousHash: null,
    payload,
    hash: "hash-1",
  };
}

describe("attachment event persistence", () => {
  it("accepts attachment metadata on run_started", () => {
    assert.equal(
      isInternalEvent(
        runStarted({
          kind: "run_started",
          input: "read the report",
          attachments: [
            {
              id: "attachment-1",
              name: "report.pdf",
              path: "/workspace/report.pdf",
              mediaType: "application/pdf",
              bytes: 10,
              kind: "pdf",
              source: "user",
              sessionId: "session-1",
              createdAt: "2026-12-03T00:00:00.000Z",
              ownership: "original",
            },
          ],
        }),
      ),
      true,
    );
  });

  it("rejects an invalid attachment kind", () => {
    assert.equal(
      isInternalEvent(
        runStarted({
          kind: "run_started",
          input: "read the report",
          attachments: [
            {
              id: "attachment-1",
              name: "report.pdf",
              path: "/workspace/report.pdf",
              mediaType: "application/pdf",
              bytes: 10,
              kind: "executable",
            },
          ],
        }),
      ),
      false,
    );
  });
});
