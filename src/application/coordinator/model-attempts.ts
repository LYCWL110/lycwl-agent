import { beginModelRequest } from "../../domain/model-request/model-request-state.ts";
import type {
  ModelProvider,
  ProviderConversationItem,
  ProviderDelta,
  ProviderRequest,
  ProviderToolCall,
  ProviderToolDefinition,
  TokenUsage,
} from "../../ports/model-provider.ts";

export type ModelAttemptOutcome =
  | Readonly<{ kind: "cancelled"; safeCode: string }>
  | Readonly<{
      kind: "completed";
      attemptNo: number;
      toolCalls: readonly ProviderToolCall[];
      text: string | null;
      /** Provider-reported token counts; absent means unknown. */
      usage?: TokenUsage;
      strippedNativeAttachments?: true;
    }>
  | Readonly<{ kind: "authentication_failure"; safeCode: string }>
  | Readonly<{ kind: "invalid_response"; safeCode: string }>
  | Readonly<{ kind: "transient_retries_exhausted"; safeCode: string }>;

export type ModelAttemptDependencies = Readonly<{
  provider: ModelProvider;
  /** Tool declarations for this request; absent uses the adapter's defaults. */
  tools?: readonly ProviderToolDefinition[];
  sleep: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /**
   * Called before each attempt is sent. A retry uses this to clear text streamed
   * by the failed attempt, so the next attempt starts from an empty display.
   */
  onAttemptStarted?: () => void;
  /**
   * Receives text deltas for display. Absent keeps the adapter on `complete`,
   * which is what auxiliary compaction requests want.
   */
  onDelta?: (delta: ProviderDelta) => void;
  /** Auxiliary regeneration and retries share one bounded attempt sequence. */
  attemptStart?: number;
  attemptLimit?: number;
  compaction?: Readonly<{ maxOutputTokens: number }>;
  onRequestStarted: (
    modelRequestId: string,
    attemptNo: number,
    credentialRevision: number | null,
  ) => Promise<
    | Readonly<{ ok: true }>
    /** False stops the request before it is sent; nothing left the process. */
    | Readonly<{ ok: false; safeCode: string }>
  >;
  /**
   * Resolve the credential revision for a new attempt. Called once per attempt so
   * a same-provider rotation applies to the next unsent request rather than being
   * frozen at Run start. Returning null means no credential binding applies.
   */
  resolveCredentialRevision?: () => Promise<number | null>;
  onRetryScheduled: (input: {
    modelRequestId: string;
    failedAttemptNo: number;
    retryAfterMs: number;
    safeCode: string;
  }) => Promise<void>;
}>;

const MAX_TRANSIENT_RETRIES = 2;

export async function completeWithBoundedRetries(
  dependencies: ModelAttemptDependencies,
  modelRequestId: string,
  conversation: readonly ProviderConversationItem[],
): Promise<ModelAttemptOutcome> {
  const limit = dependencies.attemptLimit ?? MAX_TRANSIENT_RETRIES + 1;
  let effectiveConversation = conversation;
  let attachmentFallbackUsed = false;
  for (let attemptNo = dependencies.attemptStart ?? 1; attemptNo <= limit; attemptNo += 1) {
    if (dependencies.signal?.aborted) return cancelled();
    // A retry starts a fresh display, so text from the failed attempt is not
    // mistaken for part of the new response. Clearing before the pre-send checks
    // also removes stale text while a disclosure or credential check is waiting.
    dependencies.onAttemptStarted?.();
    const request = beginModelRequest(modelRequestId, attemptNo);
    if (!request.ok) {
      return { kind: "invalid_response", safeCode: request.code };
    }
    // C03: bind the credential revision at the next not-yet-sent attempt. A
    // resolver failure must not silently send with an unknown identity, so a
    // throwing resolver is treated as an invalid response.
    let credentialRevision: number | null = null;
    if (dependencies.resolveCredentialRevision !== undefined) {
      try {
        credentialRevision = await dependencies.resolveCredentialRevision();
      } catch {
        return { kind: "invalid_response", safeCode: "credential_binding_failed" };
      }
    }
    if (dependencies.signal?.aborted) return cancelled();
    const started = await dependencies.onRequestStarted(
      modelRequestId,
      attemptNo,
      credentialRevision,
    );
    if (dependencies.signal?.aborted) return cancelled();
    if (!started.ok) {
      // A refused pre-send check is not a transient failure: nothing was sent.
      return { kind: "invalid_response", safeCode: started.safeCode };
    }
    const providerRequest: ProviderRequest = {
      modelRequestId,
      attemptNo,
      // Snapshot the conversation: the Run keeps appending to its own array, and a
      // provider that held the live reference would observe later turns inside a
      // request it already sent. A retry must also see exactly what was sent.
      conversation: [...effectiveConversation],
      ...(dependencies.tools === undefined ? {} : { tools: dependencies.tools }),
      ...(dependencies.compaction === undefined ? {} : { compaction: dependencies.compaction }),
      ...(dependencies.signal === undefined ? {} : { signal: dependencies.signal }),
    };
    const provider = dependencies.provider;
    let outputStarted = false;
    const completion = await untilAborted(
      dependencies.onDelta !== undefined && provider.stream !== undefined
        ? provider.stream(providerRequest, (delta) => {
            if (dependencies.signal?.aborted) return;
            if (delta.text.length > 0) outputStarted = true;
            dependencies.onDelta?.(delta);
          })
        : provider.complete(providerRequest),
      dependencies.signal,
    );
    if (completion === null || dependencies.signal?.aborted) return cancelled();
    if (completion.kind === "cancelled") return completion;

    if (completion.kind === "completed") {
      return {
        kind: "completed",
        attemptNo,
        toolCalls: completion.toolCalls,
        text: completion.text,
        ...(completion.usage === undefined ? {} : { usage: completion.usage }),
        ...(attachmentFallbackUsed ? { strippedNativeAttachments: true as const } : {}),
      };
    }
    if (completion.kind === "authentication_failure") {
      return { kind: "authentication_failure", safeCode: completion.safeCode };
    }
    if (completion.kind === "invalid_response") {
      if (
        !attachmentFallbackUsed &&
        !outputStarted &&
        attemptNo < limit &&
        completion.safeCode.endsWith("_attachment_rejected") &&
        hasNativeAttachments(effectiveConversation)
      ) {
        attachmentFallbackUsed = true;
        effectiveConversation = stripNativeAttachments(effectiveConversation, true);
        continue;
      }
      return { kind: "invalid_response", safeCode: completion.safeCode };
    }

    if (attemptNo >= limit) {
      return { kind: "transient_retries_exhausted", safeCode: completion.safeCode };
    }

    const retryAfterMs = Math.max(0, completion.retryAfterMs ?? 0);
    await dependencies.onRetryScheduled({
      modelRequestId,
      failedAttemptNo: attemptNo,
      retryAfterMs,
      safeCode: completion.safeCode,
    });
    if (dependencies.signal?.aborted) return cancelled();
    if (retryAfterMs > 0) {
      await untilAborted(
        dependencies.sleep(retryAfterMs, dependencies.signal),
        dependencies.signal,
      );
    }
  }

  return { kind: "invalid_response", safeCode: "attempt_limit" };
}

function cancelled(): ModelAttemptOutcome {
  return { kind: "cancelled", safeCode: "model_request_cancelled" };
}

function hasNativeAttachments(conversation: readonly ProviderConversationItem[]): boolean {
  return conversation.some(
    (item) =>
      item.kind === "user" && ((item.images?.length ?? 0) > 0 || (item.documents?.length ?? 0) > 0),
  );
}

export function stripNativeAttachments(
  conversation: readonly ProviderConversationItem[],
  explain = false,
): ProviderConversationItem[] {
  return conversation.map((item) =>
    item.kind === "user" && ((item.images?.length ?? 0) > 0 || (item.documents?.length ?? 0) > 0)
      ? {
          kind: "user" as const,
          text: explain
            ? `${item.text}\n[Attachment delivery] The provider rejected the native media. Use the available paths or PDF text/OCR.`
            : item.text,
        }
      : item,
  );
}

/** Late completions from adapters that ignore the signal cannot resume the Run. */
async function untilAborted<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (signal === undefined) return operation;
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener("abort", abort);
      resolve(null);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
