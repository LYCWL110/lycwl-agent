import type { Attachment } from "../domain/attachment/attachment.ts";
import type { AttachmentEvidence } from "../domain/evidence/evidence-ref.ts";
import type { ToolEvidence } from "../domain/evidence/tool-evidence.ts";
import type { ReportSnapshot } from "../domain/evidence/verification.ts";
import type { RunBudget } from "../domain/run/run-budget.ts";
import type { BackgroundTaskFact } from "./background-task.ts";
import type { DigestService, IdentifierFactory } from "./identity.ts";
import type { SensitiveSource } from "./sensitive-context.ts";

/**
 * Stage 1 internal verification event contract. This is not an adopted
 * external JSON Schema or durable compatibility promise.
 */
export type InternalEventPayload =
  | Readonly<{ kind: "background_task_observed"; task: BackgroundTaskFact }>
  | Readonly<{
      kind: "task_report_snapshot";
      protocolRunState: "active" | "waiting" | "completed" | "failed" | "cancelled";
      report: ReportSnapshot;
    }>
  | Readonly<{
      kind: "evidence_unavailable";
      toolCallId: string;
      ref: AttachmentEvidence;
      reason: "attachment_missing" | "hash_mismatch" | "content_not_stored";
    }>
  | Readonly<{
      kind: "tool_arguments_rejected";
      providerToolCallId: string;
      toolName: string;
      issueCount: number;
    }>
  | Readonly<{
      kind: "tool_outcome_verified";
      toolCallId: string;
      /** What the verification established, or that it could not settle the question. */
      verdict: "applied" | "not_applied" | "unresolved";
    }>
  | Readonly<{
      kind: "syntax_check_failed";
      toolCallId: string;
      path: string;
      line: number | null;
      message: string;
      /** Whether the edit was reverted; false means the file still holds the edit. */
      reverted: boolean;
      /** Why the edit is or is not in the file after the failed check. */
      rollback?: "reverted" | "conflict" | "unavailable";
    }>
  | Readonly<{
      kind: "syntax_check_skipped";
      toolCallId: string;
      path: string;
      reason: "not_supported" | "too_large" | "checker_unavailable";
    }>
  | Readonly<{
      kind: "syntax_check_passed";
      toolCallId: string;
      path: string;
    }>
  | Readonly<{
      kind: "tool_output_formatted";
      /** Provider tool call id of the mutation whose file was formatted. */
      toolCallId: string;
      path: string;
      formatter: string;
    }>
  | Readonly<{
      kind: "tool_output_format_failed";
      toolCallId: string;
      path: string;
      reason: string;
    }>
  | Readonly<{
      kind: "snapshot_unavailable";
      /** Provider tool call id of the mutation whose target could not be captured. */
      toolCallId: string;
      path: string;
      reason: "too_large" | "limit_exceeded" | "capture_failed";
    }>
  | Readonly<{
      kind: "tool_output_spilled";
      /** Identifier of the stored copy, used as its file name. */
      toolCallId: string;
      providerToolCallId: string;
      toolName: string;
      totalUnits: number;
      previewUnits: number;
      reference: string;
      /** Whether the reference is inside the workspace and readable as-is. */
      readable: boolean;
    }>
  | Readonly<{ kind: "run_budget_updated"; budget: RunBudget; costUnknown: boolean }>
  | Readonly<{ kind: "sensitive_source_recorded"; source: SensitiveSource }>
  | Readonly<{
      kind: "sensitive_disclosure_requested";
      disclosureId: string;
      modelRequestId: string;
      requestVersion: number;
      requestFingerprint: string;
      safePreview: string;
      sourceIds: readonly string[];
    }>
  | Readonly<{
      kind: "sensitive_disclosure_decided";
      disclosureId: string;
      modelRequestId: string;
      requestVersion: number;
      requestFingerprint: string;
      decision: "approved" | "denied" | "cancelled" | "invalidated";
      commandId: string | null;
    }>
  | Readonly<{
      kind: "run_started";
      input: string;
      /** Paths and ownership for attachments carried by this task. */
      attachments?: readonly Attachment[];
    }>
  | Readonly<{
      kind: "run_model_binding";
      providerId: string;
      modelId: string;
      protocolId: string;
      adapterVersion: string;
      endpointFingerprint: string;
      catalogSnapshotId: string;
      capabilitySnapshotId: string;
      /** Reference and revision only; never a secret value. */
      credentialRef: string;
      credentialRevision: number;
    }>
  | Readonly<{
      kind: "run_waiting";
      reason: "configuration" | "approval" | "user_input" | "recovery" | "external_dependency";
      safeCode: string;
      waitToken: string;
      requestVersion: number;
    }>
  | Readonly<{ kind: "run_completed"; text: string | null }>
  | Readonly<{ kind: "run_failed"; safeCode: string }>
  | Readonly<{ kind: "run_cancelled"; safeCode: string }>
  | Readonly<{ kind: "run_cancel_requested"; commandId: string }>
  | Readonly<{ kind: "run_resumed" }>
  | Readonly<{
      kind: "context_compacted";
      /** Hash of the artifact that replaced the summarised groups. */
      artifactSha256: string;
      /** Groups replaced by this artifact. */
      summarizedGroupIds: readonly string[];
      /** Groups kept verbatim after the summary. */
      recentSuffixGroupIds: readonly string[];
      /** Highest authoritative seq this compaction covered. */
      sourceHighWaterSeq: number;
      estimatedAuxiliaryTokens: number;
      /** Version of the summary artifact shape. */
      artifactVersion: number;
      /**
       * The rendered summary that replaced the summarised groups. Recorded so a
       * rebuilt Session can present the summary rather than replaying the
       * original turns it was meant to replace.
       */
      summaryText: string;
      /** Actual current-Run inputs retained verbatim alongside the summary. */
      pinnedUserInputs?: readonly string[];
    }>
  | Readonly<{
      kind: "context_compaction_rejected";
      reason: "capacity_insufficient" | "invalid_artifact" | "attempts_exhausted";
      detail: string;
    }>
  | Readonly<{
      kind: "no_progress_detected";
      decision: "warn" | "block";
      detail: string;
      toolName: string;
    }>
  | Readonly<{
      kind: "model_request_started";
      modelRequestId: string;
      attemptNo: number;
      /** Supplementary inputs present in this main request; absent on older records. */
      includedInputIds?: readonly string[];
      /** Credential revision actually used for this attempt, if a route is bound. */
      credentialRevision?: number;
    }>
  | Readonly<{
      kind: "model_retry_scheduled";
      modelRequestId: string;
      failedAttemptNo: number;
      retryAfterMs: number;
      safeCode: string;
    }>
  | Readonly<{
      kind: "model_response_validated";
      modelRequestId: string;
      attemptNo: number;
      toolCallCount: number;
      text: string | null;
      toolCalls?: readonly Readonly<{
        providerToolCallId: string;
        toolName: string;
        arguments: unknown;
      }>[];
      /**
       * Token counts the provider reported for this request, when it reported any.
       * Absent means unknown, which is not the same as zero.
       */
      usage?: Readonly<{
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens?: number;
        reasoningTokens?: number;
      }>;
    }>
  | Readonly<{
      kind: "tool_call_received";
      toolCallId: string;
      providerToolCallId: string;
      toolName: string;
      /**
       * Canonicalized arguments. Recorded so a restart can rebuild the
       * assistant turn it belonged to; without them the replayed history would
       * contain a tool call with no input.
       */
      arguments: unknown;
    }>
  | Readonly<{
      kind: "approval_requested";
      approvalId: string;
      toolCallId: string;
      toolName: string;
      safePreview: string;
    }>
  | Readonly<{
      kind: "approval_decided";
      approvalId: string;
      toolCallId: string;
      decision: "approved" | "denied";
    }>
  | Readonly<{
      kind: "approval_grant_revoked";
      approvalId: string;
      toolCallId: string;
      reason: "restart" | "superseded_input" | "precondition_changed";
    }>
  | Readonly<{
      kind: "run_input_queued";
      inputId: string;
      text: string;
      acceptedSeq: number;
    }>
  | Readonly<{
      kind: "run_input_withdrawn";
      inputId: string;
    }>
  | Readonly<{
      kind: "run_input_batch_consumed";
      inputIds: readonly string[];
      throughSeq: number;
      taskRevision: number;
    }>
  | Readonly<{
      kind: "tool_call_cancelled";
      toolCallId: string;
      providerToolCallId?: string;
      toolName: string;
      reason: "user_input_superseded" | "run_cancelled" | "sibling_stopped";
    }>
  | Readonly<{
      kind: "question_requested";
      questionId: string;
      toolCallId: string;
      question: string;
      answerType: "choice" | "text" | "confirmation";
      waitToken: string;
      requestVersion: number;
    }>
  | Readonly<{
      kind: "question_answered";
      questionId: string;
      toolCallId: string;
      answerText: string;
    }>
  | Readonly<{
      kind: "question_declined";
      questionId: string;
      toolCallId: string;
    }>
  | Readonly<{
      kind: "question_cancelled";
      questionId: string;
      toolCallId: string;
    }>
  | Readonly<{
      kind: "question_unavailable";
      questionId: string;
      toolCallId: string;
    }>
  | Readonly<{
      kind: "question_view_closed";
      questionId: string;
    }>
  | Readonly<{
      kind: "tool_result_delivery_blocked";
      reason: "owned_key_detected" | "guard_failure";
    }>
  | Readonly<{
      kind: "todo_replaced";
      revision: number;
      items: readonly Readonly<{
        id: string;
        content: string;
        state: "pending" | "in_progress" | "completed" | "cancelled";
      }>[];
    }>
  | Readonly<{
      kind: "tool_dispatch_committed";
      dispatchId: string;
      toolCallId: string;
      approvalId: string | null;
    }>
  | Readonly<{
      kind: "tool_execution_started";
      toolCallId: string;
      toolName: string;
    }>
  | Readonly<{
      kind: "tool_execution_finished";
      toolCallId: string;
      status: "succeeded" | "failed" | "cancelled" | "outcome_unknown";
      safeCode: string | null;
      text: string | null;
      /**
       * Whether the recorded result is complete.
       *
       * Absent on older records and on complete results, so a replay treats a
       * missing value as complete rather than as unknown.
       */
      completeness?: Readonly<{
        outcome: "complete" | "partial" | "unconfirmed";
        reason?: string;
        continuation?: string;
      }>;
      /** Name of the tool, so a replay can rebuild the result without a lookup. */
      toolName?: string;
      evidence?: ToolEvidence;
    }>
  | Readonly<{
      kind: "tool_execution_denied";
      toolCallId: string;
      toolName: string;
    }>;

export type InternalEventBody = Readonly<{
  schemaVersion: 1;
  eventId: string;
  sessionId: string;
  runId: string;
  seq: number;
  timestampUtc: string;
  type: InternalEventPayload["kind"];
  correlationId: string;
  causationId: string | null;
  previousEventId: string | null;
  previousHash: string | null;
  payload: InternalEventPayload;
}>;

export type InternalEvent = InternalEventBody & Readonly<{ hash: string }>;

export type EventInput = Readonly<{
  sessionId: string;
  runId: string;
  type: InternalEventPayload["kind"];
  correlationId: string;
  causationId: string | null;
  timestampUtc: string;
  payload: InternalEventPayload;
}>;

export interface EventLog {
  append(input: EventInput): Promise<InternalEvent>;
  read(sessionId: string): Promise<readonly InternalEvent[]>;
}

export class InMemoryEventLog implements EventLog {
  readonly #eventsBySession = new Map<string, InternalEvent[]>();
  readonly #ids: IdentifierFactory;
  readonly #digests: DigestService;
  #writeTail: Promise<void> = Promise.resolve();

  constructor(ids: IdentifierFactory, digests: DigestService) {
    this.#ids = ids;
    this.#digests = digests;
  }

  append(input: EventInput): Promise<InternalEvent> {
    const operation = this.#writeTail.then(() => this.#appendNow(input));
    this.#writeTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async read(sessionId: string): Promise<readonly InternalEvent[]> {
    await this.#writeTail;
    return [...(this.#eventsBySession.get(sessionId) ?? [])];
  }

  async #appendNow(input: EventInput): Promise<InternalEvent> {
    const events = this.#eventsBySession.get(input.sessionId) ?? [];
    const previous = events.at(-1) ?? null;
    const body: InternalEventBody = {
      schemaVersion: 1,
      eventId: this.#ids.create(),
      sessionId: input.sessionId,
      runId: input.runId,
      seq: (previous?.seq ?? 0) + 1,
      timestampUtc: input.timestampUtc,
      type: input.type,
      correlationId: input.correlationId,
      causationId: input.causationId,
      previousEventId: previous?.eventId ?? null,
      previousHash: previous?.hash ?? null,
      payload: input.payload,
    };
    const event: InternalEvent = {
      ...body,
      hash: await this.#digests.sha256Canonical(body),
    };
    events.push(event);
    this.#eventsBySession.set(input.sessionId, events);
    return event;
  }
}
