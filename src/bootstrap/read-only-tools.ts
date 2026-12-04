import { realpath, stat } from "node:fs/promises";
import { tavilySearch, toWebSearchRun } from "../adapters/network/tavily-adapter.ts";
import { createBackgroundRegistry } from "../adapters/platform-background.ts";
import { createProcessSupervisor } from "../adapters/platform-process.ts";
import { createBackgroundTools } from "../adapters/tools/background-tools.ts";
import { createReadDocumentTool } from "../adapters/tools/document-tool.ts";
import { createLspTools } from "../adapters/tools/lsp-tools.ts";
import { createMemorySearchTool } from "../adapters/tools/memory-tool.ts";
import { createMutationTools } from "../adapters/tools/mutation-tools.ts";
import { createApplyPatchTool } from "../adapters/tools/patch-tool.ts";
import { createReadPdfTool } from "../adapters/tools/pdf-tool.ts";
import { createReadFileTool } from "../adapters/tools/read-file-tool.ts";
import { createSearchTools } from "../adapters/tools/search-tools.ts";
import { createShellTool } from "../adapters/tools/shell-tool.ts";
import { createSkillTool } from "../adapters/tools/skill-tool.ts";
import { createTodoTool } from "../adapters/tools/todo-tool.ts";
import { createWebTools } from "../adapters/tools/web-tools.ts";
import { createWriteTools } from "../adapters/tools/write-tools.ts";
import { resolveWebFetchHost } from "../adapters/windows/dns-resolver.ts";
import { createLspRegistry } from "../adapters/windows/lsp-registry.ts";
import { pinnedFetch } from "../adapters/windows/pinned-https-client.ts";
import { createSearchLedger, makeReservationId } from "../adapters/windows/search-ledger.ts";
import { createSearchScope } from "../adapters/windows/search-scope.ts";
import { createSkillLoader } from "../adapters/windows/skill-loader.ts";
import type { ToolEvidence } from "../domain/evidence/tool-evidence.ts";
import { emptyTodoList } from "../domain/planning/todo.ts";
import type { OwnedKeyRegistry } from "../domain/security/owned-key-guard.ts";
import type { ApprovalGate } from "../ports/approval-gate.ts";
import type { BackgroundObserver } from "../ports/background-task.ts";
import type { EvidenceStore } from "../ports/evidence-store.ts";
import type { IdentifierFactory } from "../ports/identity.ts";
import type { MemoryStore } from "../ports/memory-store.ts";
import type {
  ToolDefinition,
  ToolExecutionRequest,
  ToolExecutionResult,
  ToolExecutor,
} from "../ports/tool-executor.ts";
import { resolveWorkspacePath } from "../services/permission/workspace-path.ts";
import {
  createFileReader,
  createFsAdapter,
  createMutationAdapter,
  createWriteAdapter,
  hostPlatform,
  shellCommand,
  shellExecutable,
} from "./platform.ts";

/**
 * Composition root for the delivered filesystem slices.
 *
 * Read-only tools (Stage 2A) and write tools (Stage 2B) are wired to real disk.
 * Optional process, LSP and network delegates follow their explicit build flags.
 * Unavailable tool names fail closed with `tool_unavailable_in_build`.
 */
export const UNAVAILABLE_CODE = "tool_unavailable_in_build";

/** Harness-managed User-Agent; the model never supplies it. */
const HARNESS_USER_AGENT = "lycwl-agent/0.1";

export type WorkspaceToolsOptions = Readonly<{
  workspaceRoot: string;
  approvals: ApprovalGate;
  ids: IdentifierFactory;
  /** Set false to keep the build read-only even where writes are implemented. */
  enableWrites?: boolean;
  /**
   * Set true only where G02 supervision has been validated on this host. When
   * false, `shell` and the background tools stay unavailable.
   */
  enableProcesses?: boolean;
  /**
   * Set true only where LSP supervision has been validated. A language server
   * must also be started explicitly with an approved instance; enabling this flag
   * alone exposes the tools and does not spawn anything.
   */
  enableLsp?: boolean;
  /**
   * Web tools are on by default. Every request still needs its own approval.
   * Set false to leave `web_search` and `web_fetch` unwired.
   */
  enableWeb?: boolean;
  /**
   * Expose the Harness `web_search` tool. Set false when the selected Provider
   * performs search natively inside the model request; `web_fetch` stays.
   */
  enableWebSearch?: boolean;
  imageInputSupported?: boolean;
  /**
   * Register the `skill` tool. It loads a workspace Skill body into context as
   * untrusted project material; it grants no approval or permission.
   */
  enableSkills?: boolean;
  /** Search ledger directory; defaults to the confirmed LOCALAPPDATA path. */
  searchLedgerDirectory?: string;
  /** Identity used for quota accounting; defaults to this process. */
  sessionId?: string;
  runId?: string;
  /**
   * Resolve the search API key through the credential boundary. Returning null
   * means "not configured". A raw environment read is deliberately not offered:
   * secrets live in Credential Manager behind a purpose-bound reference.
   */
  resolveSearchApiKey?: () => Promise<string | null>;
  /** User-authored memory; when present, the explicit `memory_search` tool is available. */
  memory?: MemoryStore;
  memoryProjectRoot?: string;
  /** Injected clock for memory expiry checks. */
  nowUtc?: () => string;
  ownedKeys?: OwnedKeyRegistry;
  refreshOwnedKeys?: () => Promise<void>;
  evidenceStore?: EvidenceStore;
  /**
   * Connected MCP servers, already approved and started by the caller. Their tools
   * are namespaced and every call still needs its own approval.
   */
  mcp?: ToolExecutor;
  /**
   * The discovery tool, present only when the MCP tool count makes listing every
   * schema wasteful.
   */
  discover?: ToolExecutor;
}>;

export function createReadOnlyWorkspaceTools(options: WorkspaceToolsOptions): ToolExecutor {
  return createWorkspaceTools({
    ...options,
    enableWrites: false,
    enableProcesses: false,
    // Read-only also opts out of network effects. The tools themselves remain
    // approval-gated when web is enabled explicitly.
    enableWeb: false,
  });
}

export function createWorkspaceTools(options: WorkspaceToolsOptions): ToolExecutor {
  const { workspaceRoot, approvals, ids } = options;
  const enableWrites = options.enableWrites !== false;
  const enableProcesses = options.enableProcesses === true;
  const enableLsp = options.enableLsp === true;
  const enableWeb = options.enableWeb !== false;
  const searchLedger = createSearchLedger(
    options.searchLedgerDirectory === undefined ? {} : { directory: options.searchLedgerDirectory },
  );
  const ledgerSessionId = options.sessionId ?? "local-session";
  const ledgerRunId = options.runId ?? "local-run";
  const lspRegistry = createLspRegistry({
    inheritedEnvironment: { ...process.env } as Record<string, string>,
  });

  const fsAdapter = createFsAdapter({ workspaceRoot });
  const reader = createFileReader({ workspaceRoot });
  const writer = createWriteAdapter({ workspaceRoot });
  const mutator = createMutationAdapter({ workspaceRoot });

  const readFile = createReadFileTool({
    workspaceRoot,
    approvals,
    ids,
    inspectTarget: async (requestedPath) => {
      const inspected = await fsAdapter.inspect(requestedPath);
      if (!inspected.ok) throw new Error(inspected.code);
      return { snapshot: inspected.snapshot, target: { ...inspected.target, requestedPath } };
    },
    readBytes: async (requestedPath) => {
      const read = await reader.readFile(requestedPath);
      if (!read.ok) throw new Error(read.code);
      return read.bytes;
    },
  });

  const readPdf = createReadPdfTool({
    workspaceRoot,
    imageInputSupported: options.imageInputSupported === true,
    ...(options.ownedKeys === undefined ? {} : { ownedKeys: options.ownedKeys }),
    ...(options.refreshOwnedKeys === undefined
      ? {}
      : { refreshOwnedKeys: options.refreshOwnedKeys }),
  });
  const readDocument = createReadDocumentTool({ workspaceRoot });

  const scope = createSearchScope(workspaceRoot, reader, fsAdapter);
  const search = createSearchTools({
    begin: scope.begin,
    scopeFacts: scope.facts,
    listEntries: scope.listEntries,
    readText: scope.readText,
  });

  const writes = enableWrites
    ? createWriteTools({
        approvals,
        inspectTarget: async (requestedPath) => {
          try {
            return await writer.inspectTarget(requestedPath);
          } catch (error) {
            throw new Error(error instanceof Error ? error.message : "invalid_path");
          }
        },
        readBytes: async (requestedPath) => writer.readBytes(requestedPath),
        writeBytes: async (requestedPath, bytes, expected) => {
          const result = await writer.writeBytes(requestedPath, bytes, expected);
          if (!result.ok) throw new Error(result.code);
        },
      })
    : null;

  const patch = enableWrites
    ? createApplyPatchTool({
        inspectTargets: async (paths) => {
          const snapshots = [];
          for (const candidate of paths) {
            snapshots.push(await writer.inspectPatchTarget(candidate));
          }
          return snapshots;
        },
        writeBytes: async (requestedPath, bytes, expected) => {
          const result = await writer.writeBytes(requestedPath, bytes, expected);
          if (!result.ok) throw new Error(result.code);
        },
      })
    : null;

  const mutations = enableWrites
    ? createMutationTools({
        caseSensitive: hostPlatform === "linux",
        inspectDeleteTargets: async (paths) => mutator.inspectDeleteTargets(paths),
        inspectRename: async (from, to) => mutator.inspectRename(from, to),
        deletePath: async (target) => mutator.deletePath(target),
        renamePath: async (from, to) => mutator.renamePath(from, to),
      })
    : null;

  const processes = enableProcesses
    ? createShellTool({
        platform: hostPlatform,
        sessionMode: enableWrites ? "workspace_write" : "read_only",
        inheritedEnvironment: { ...process.env } as Record<string, string>,
        runShell: async (request, environment, signal, toolCallId) => {
          await options.refreshOwnedKeys?.();
          const supervisor = createProcessSupervisor(
            options.ownedKeys === undefined ? {} : { ownedKeys: options.ownedKeys },
          );
          const outcome = await supervisor.runToCompletion({
            command: request.command,
            cwd: request.cwd,
            timeoutMs: request.timeoutMs,
            environment,
            ...(signal === undefined ? {} : { signal }),
          });
          if (outcome.kind === "failed") {
            return { kind: "unknown", safeCode: outcome.code };
          }
          let evidence: ToolEvidence | undefined;
          let deliveryBlocked = outcome.deliveryBlocked;
          if (options.evidenceStore !== undefined) {
            evidence = {
              captureId: null,
              manifestSha256: null,
              capturedBytes: 0,
              rawComplete: false,
              rawTruncationReason:
                deliveryBlocked !== null
                  ? "blocked"
                  : outcome.outputLimitExceeded
                    ? "raw_limit"
                    : "capture_interrupted",
              attachments: [],
            };
            if (
              deliveryBlocked === null &&
              outcome.rawOutput !== undefined &&
              toolCallId !== undefined
            ) {
              const stored = await options.evidenceStore.publishProcessOutput({
                toolCallId,
                ...outcome.rawOutput,
              });
              if (stored.ok) evidence = stored.evidence;
              else if (stored.code === "protected_delivery_blocked") {
                deliveryBlocked = stored.reason;
                evidence = { ...evidence, rawTruncationReason: "blocked" };
              } else evidence = { ...evidence, rawTruncationReason: "storage_failed" };
            }
          }
          const captured = evidence === undefined ? {} : { evidence };
          if (outcome.cancelled)
            return {
              kind: "unknown",
              safeCode: "shell_cancelled_outcome_unknown",
              deliveryBlocked,
              ...captured,
            };
          return outcome.timedOut
            ? {
                kind: "timed_out",
                stdout: outcome.stdout,
                stderr: outcome.stderr,
                rawBytes: outcome.rawBytes,
                captureComplete: outcome.captureComplete,
                deliveryBlocked,
                ...captured,
              }
            : {
                kind: "completed",
                exitCode: outcome.exitCode,
                stdout: outcome.stdout,
                stderr: outcome.stderr,
                rawBytes: outcome.rawBytes,
                captureComplete: outcome.captureComplete,
                deliveryBlocked,
                ...captured,
              };
        },
      })
    : null;

  const backgroundObservers = new Set<BackgroundObserver>();
  const backgroundRegistry = enableProcesses
    ? createBackgroundRegistry({
        sessionMode: enableWrites ? "workspace_write" : "read_only",
        inheritedEnvironment: { ...process.env } as Record<string, string>,
        ...(options.evidenceStore === undefined ? {} : { createId: () => ids.create() }),
        observe: async (fact) => {
          for (const observer of backgroundObservers) await observer(fact);
        },
        ...(options.evidenceStore === undefined ? {} : { evidenceStore: options.evidenceStore }),
        ...(options.ownedKeys === undefined ? {} : { ownedKeys: options.ownedKeys }),
        ...(options.refreshOwnedKeys === undefined
          ? {}
          : { refreshOwnedKeys: options.refreshOwnedKeys }),
      })
    : null;
  const background =
    backgroundRegistry === null ? null : createBackgroundTools(backgroundRegistry.dependencies);

  const delegates: ToolExecutor[] = [readFile, readPdf, readDocument, search];
  // Todo is a planning tool with no side effects. Its list is held by the caller so
  // a restart restores it from events rather than trusting the model.
  const todoTool = createTodoTool({
    getList: () => emptyTodoList(),
    setList: () => undefined,
  });
  delegates.push(todoTool);
  if (options.enableSkills === true) {
    const loader = createSkillLoader({ workspaceRoot });
    delegates.push(
      createSkillTool({
        load: async ({ skillId }) => {
          const loaded = await loader.load({ skillId });
          return loaded.ok
            ? { ok: true as const, block: loaded.block, skillId: loaded.skillId }
            : {
                ok: false as const,
                code: loaded.code,
                ...(loaded.detail === undefined ? {} : { detail: loaded.detail }),
              };
        },
      }),
    );
  }
  if (writes !== null) delegates.push(writes);
  if (patch !== null) delegates.push(patch);
  if (mutations !== null) delegates.push(mutations);
  if (processes !== null) delegates.push(processes);
  if (background !== null) delegates.push(background);
  if (enableLsp === true) {
    delegates.push(createLspTools(lspRegistry.dependencies));
  }
  if (enableWeb === true) {
    delegates.push(
      createWebTools({
        surchargeRulesReviewed: false,
        enableSearch: options.enableWebSearch !== false,
        resolveAddresses: async (host) => {
          const resolved = await resolveWebFetchHost(host);
          if (!resolved.ok) throw new Error(resolved.code);
          return resolved.addresses;
        },
        runSearch: async (request, toolCallId, owner) => {
          // The coordinator's Run identity is authoritative for the per-Run
          // quota. The constructor defaults are only for callers outside a Run.
          const sessionId = owner?.sessionId ?? ledgerSessionId;
          const runId = owner?.runId ?? ledgerRunId;
          if (options.resolveSearchApiKey === undefined) {
            // No credential boundary was composed, so there is nothing to
            // authenticate with. This is a definite non-send, not a charge.
            return { kind: "unknown", safeCode: "search_backend_not_configured" };
          }
          // Resolve the credential BEFORE reserving quota: a missing key means
          // nothing can be sent, so it must not consume a reservation. The value
          // is resolved once per call, at the point of use, so a rotation is
          // honoured by the next call rather than frozen at composition time.
          let apiKey: string | null;
          try {
            apiKey = await options.resolveSearchApiKey();
          } catch {
            apiKey = null;
          }
          if (apiKey === null || apiKey.length === 0) {
            return { kind: "unknown", safeCode: "search_backend_not_configured" };
          }
          // C07: a durable reservation must exist before the request is sent.
          const reservationId = makeReservationId({
            sessionId,
            runId,
            toolCallId,
            query: request.query,
          });
          const recordedAtUtc = new Date().toISOString();
          const reserved = await searchLedger.reserve({
            reservationId,
            utcMonth: recordedAtUtc.slice(0, 7),
            runId,
            sessionId,
            recordedAtUtc,
          });
          if (!reserved.ok) {
            return { kind: "unknown", safeCode: `search_${reserved.code}` };
          }

          const sent = await searchLedger.record({
            ...reserved.value,
            kind: "possibly_sent",
          });
          if (!sent.ok) {
            return { kind: "unknown", safeCode: "search_ledger_write_failed" };
          }

          const result = await tavilySearch(
            {
              query: request.query,
              count: request.count,
            },
            apiKey,
          );

          await searchLedger.record({
            ...reserved.value,
            kind: result.ok ? "reported" : "uncertain",
            chargeUsd: result.ok ? 0 : null,
          });

          return toWebSearchRun(result);
        },
        runFetch: async (request, approvedAddresses) => {
          const fetched = await pinnedFetch({
            url: request.url,
            host: request.host,
            scheme: request.scheme,
            headers: request.headers,
            approvedAddresses,
            userAgent: HARNESS_USER_AGENT,
          });
          if (!fetched.ok) return { kind: "unknown", safeCode: fetched.code };
          if (fetched.location !== null) {
            return {
              kind: "response",
              status: fetched.status,
              location: fetched.location,
              bodyText: "",
              rawBytes: fetched.wireBytes,
            };
          }
          return {
            kind: "response",
            status: fetched.status,
            location: null,
            bodyText: fetched.bodyText,
            rawBytes: fetched.wireBytes,
          };
        },
      }),
    );
  }

  if (options.memory !== undefined && options.memoryProjectRoot !== undefined) {
    delegates.push(
      createMemorySearchTool({
        store: options.memory,
        projectRoot: options.memoryProjectRoot,
        nowUtc: options.nowUtc ?? (() => new Date().toISOString()),
      }),
    );
  }

  if (options.mcp !== undefined) delegates.push(options.mcp);
  if (options.discover !== undefined) delegates.push(options.discover);

  function resolveDelegate(toolName: string): ToolExecutor | null {
    for (const delegate of delegates) {
      if (delegate.getDefinition(toolName) !== null) return delegate;
    }
    return null;
  }

  const processSnapshots = new Map<string, string>();
  const isStart = (request: ToolExecutionRequest) =>
    request.toolName === "shell" || request.toolName === "background_start";
  async function normalize(request: ToolExecutionRequest): Promise<ToolExecutionRequest> {
    if (!isStart(request)) return request;
    const args = request.arguments as Record<string, unknown> | null;
    if (args === null || typeof args !== "object" || typeof args["cwd"] !== "string")
      throw new Error("invalid_arguments");
    const supplied = resolveWorkspacePath(workspaceRoot, args["cwd"]);
    if (!supplied.ok) throw new Error("invalid_path");
    const resolved = await realpath(supplied.value.absolutePath);
    if (hostPlatform === "linux") {
      const checked = resolveWorkspacePath(workspaceRoot, resolved);
      if (!checked.ok || !checked.value.withinWorkspace) throw new Error("invalid_cwd");
    }
    const info = await stat(resolved);
    if (!info.isDirectory()) throw new Error("invalid_cwd");
    return { ...request, arguments: { ...args, cwd: resolved } };
  }
  async function processIdentity(request: ToolExecutionRequest) {
    const normalized = await normalize(request);
    const cwd = (normalized.arguments as { cwd: string }).cwd;
    const info = await stat(cwd, { bigint: true });
    return JSON.stringify([normalized.arguments, `${info.dev}:${info.ino}`, shellExecutable()]);
  }

  return {
    getDefinition(toolName: string): ToolDefinition | null {
      for (const delegate of delegates) {
        const definition = delegate.getDefinition(toolName);
        if (definition !== null) return definition;
      }
      return null;
    },

    async preview(request: ToolExecutionRequest) {
      const normalized = await normalize(request);
      if (isStart(request)) {
        processSnapshots.set(request.toolCallId, await processIdentity(request));
      }
      const delegate = resolveDelegate(request.toolName);
      const preview = delegate?.preview === undefined ? null : await delegate.preview(normalized);
      const command = (normalized.arguments as { command?: unknown } | null)?.command;
      return isStart(request) && typeof command === "string"
        ? `${preview}\nexecutable=${shellExecutable()}\ncommandLine=${shellCommand(command)}\noutputEncoding=utf-8\ncapture=guarded memory pipes; stdout+stderr limit=8388608 bytes${hostPlatform === "linux" ? "\nsupervision=process group with parent-disconnect watchdog; detached sessions are not contained" : ""}`
        : preview;
    },
    async requiresApproval(request) {
      return (await resolveDelegate(request.toolName)?.requiresApproval?.(request)) ?? false;
    },
    async revalidateApproval(request) {
      if (isStart(request))
        return processSnapshots.get(request.toolCallId) === (await processIdentity(request));
      return (await resolveDelegate(request.toolName)?.revalidateApproval?.(request)) ?? true;
    },
    discardApproval(id) {
      processSnapshots.delete(id);
      for (const delegate of delegates) delegate.discardApproval?.(id);
    },
    observeBackground(observer) {
      backgroundObservers.add(observer);
      return () => {
        backgroundObservers.delete(observer);
      };
    },
    async flushBackground() {
      await backgroundRegistry?.flush();
    },
    async cancelAll() {
      const results = await Promise.allSettled([
        Promise.resolve().then(async () => {
          await backgroundRegistry?.disposeAll();
          await backgroundRegistry?.flush();
        }),
        lspRegistry.close(),
        Promise.resolve().then(async () => {
          await options.mcp?.cancelAll?.();
        }),
      ]);
      if (results.some((result) => result.status === "rejected")) {
        throw new Error("session_cleanup_failed");
      }
    },

    async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
      const delegate = resolveDelegate(request.toolName);
      if (delegate === null) {
        return { status: "failed", safeCode: UNAVAILABLE_CODE, text: null };
      }
      try {
        const normalized = await normalize(request);
        if (request.signal?.aborted)
          return { status: "failed", safeCode: "tool_cancelled", text: null };
        if (
          isStart(request) &&
          request.approvalGranted &&
          processSnapshots.get(request.toolCallId) !== (await processIdentity(request))
        )
          return { status: "failed", safeCode: "process_precondition_changed", text: null };
        const result = await delegate.execute(normalized);
        processSnapshots.delete(request.toolCallId);
        return result;
      } catch (error) {
        const safeCode = error instanceof Error ? error.message : "read_failed";
        return { status: "failed", safeCode, text: null };
      }
    },
  };
}
