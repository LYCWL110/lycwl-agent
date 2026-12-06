import path from "node:path";
import { createSnapshotStore } from "../adapters/persistence/snapshot-store.ts";
import { fetchModelDetails, fetchModelList } from "../adapters/providers/model-list.ts";
import { createConfigStore } from "../adapters/windows/config-store.ts";
import { createFileVault } from "../adapters/windows/file-credential-vault.ts";
import { createSessionCatalog } from "../adapters/windows/session-catalog.ts";
import type {
  AttachmentProviderPolicies,
  CapabilityCatalog,
} from "../domain/attachment/capabilities.ts";
import { parseJsonc, toPlainValue } from "../domain/config/jsonc.ts";
import { readProviderConfig, validateProviderConfig } from "../domain/config/provider-config.ts";
import { sessionLabel } from "../domain/session/session-catalog.ts";
import {
  attachmentAvailabilityWarnings,
  attachmentsFromEvents,
  checkAttachmentAvailability,
} from "../services/attachments/attachment-availability.ts";
import { createTuiController } from "../tui/controller.ts";
import { bundledAssetSource } from "../web/assets.ts";
import type {
  WebConfigRequest,
  WebConfiguration,
  WebModelRequest,
  WebModelResponse,
  WebModelsRequest,
  WebModelsResponse,
  WebSessionCatalog,
  WebSessionRuntime,
} from "../web/protocol.ts";
import { startWebServer } from "../web/server.ts";
import { createWebSessionHost } from "../web/session-host.ts";
import { createAttachmentStore, deleteSessionAttachments } from "./attachment-store.ts";
import type { PermissionMode } from "./permission-mode.ts";
import { describeSelection, selectRuntime } from "./runtime-selection.ts";
import { canResumeSession } from "./session-launch.ts";
import { type SaveSetupResult, saveSetup } from "./setup-save.ts";
import { undoSessionChanges } from "./undo.ts";

/**
 * Browser presentation entry point for `lycwl web`.
 *
 * The web server is a second front end over the same Runtime: each Session is
 * assembled exactly like the TUI's Session (configuration, credentials, Provider,
 * Coordinator), then wrapped in a `TuiController` the server can drive. Bootstrap
 * keeps this composition because only it knows the process-wide directories.
 */
export type WebLaunchOptions = Readonly<{
  workspaceRoot: string;
  configDirectory: string;
  dataDirectory: string;
  capabilityCatalog: CapabilityCatalog;
  attachmentProviderPolicies?: AttachmentProviderPolicies;
  attachmentQuotaBytes?: number;
  attachmentTtlMs?: number;
  /** Largest PDF sent to the Provider as a native document block. */
  nativePdfMaxBytes?: number;
  permissionMode: PermissionMode;
  enableSkills: boolean;
  /** Initial Session; the browser can open others through the sidebar. */
  sessionId: string;
  /** Port to bind on loopback, or null for an ephemeral port. */
  port: number | null;
  /** Diagnostics go to stderr in the same shape as the TUI launch. */
  write: (text: string) => void;
  /** Called when the browser asks the server to shut down. */
  onQuit?: () => void;
}>;

export type WebLaunch = Readonly<{
  url: string;
  port: number;
  close: () => Promise<void>;
}>;

export async function launchWeb(options: WebLaunchOptions): Promise<WebLaunch> {
  const configStore = createConfigStore({ directory: options.configDirectory });
  const vault = createFileVault({ directory: options.configDirectory });
  const baseSessionCatalog = createWebSessionCatalog(options.dataDirectory);
  const attachmentStore = createAttachmentStore({
    workspaceRoot: options.workspaceRoot,
    ...(options.attachmentQuotaBytes === undefined
      ? {}
      : { quotaBytes: options.attachmentQuotaBytes }),
    ...(options.attachmentTtlMs === undefined ? {} : { ttlMs: options.attachmentTtlMs }),
  });
  const sessionCatalog: WebSessionCatalog = {
    ...baseSessionCatalog,
    remove: async (sessionId) => {
      const result = await baseSessionCatalog.remove(sessionId);
      if (result.ok)
        await deleteSessionAttachments(options.workspaceRoot, sessionId).catch(() => undefined);
      return result;
    },
  };

  const assembleSession = async (sessionId: string): Promise<WebSessionRuntime> => {
    const loaded = await configStore.load();
    const current = loaded.ok ? parseSettings(loaded.value.text) : null;
    const chosen = await selectRuntime({
      workspaceRoot: options.workspaceRoot,
      dataDirectory: options.configDirectory,
      stateDirectory: options.dataDirectory,
      settings: current,
      capabilityCatalog: options.capabilityCatalog,
      ...(options.attachmentProviderPolicies === undefined
        ? {}
        : { attachmentProviderPolicies: options.attachmentProviderPolicies }),
      hasSettings: loaded.ok,
      enableWrites: options.permissionMode === "full",
      enableSkills: options.enableSkills,
      enableProcesses: options.permissionMode === "full",
      enableWeb: options.permissionMode === "full",
      readOnly: options.permissionMode === "read-only",
      sessionId,
    });
    const lines = describeSelection(chosen);
    if (lines.length > 0) options.write(lines.join("\n"));

    const controller = createTuiController({
      ...(chosen.kind === "real" ? { memory: chosen.memory } : {}),
      workspaceRoot: options.workspaceRoot,
      ...(options.enableSkills
        ? {
            skillCatalog: async () => {
              const { createSkillDiscovery } = await import(
                "../adapters/windows/skill-discovery.ts"
              );
              const discovery = createSkillDiscovery({ workspaceRoot: options.workspaceRoot });
              const result = await discovery.discover({ enabled: true });
              if (!result.ok) return { ok: false as const, code: result.code };
              return {
                ok: true as const,
                skills: result.catalog.skills.map((skill) => ({
                  skillId: skill.skillId,
                  description: skill.description,
                  bytes: skill.bytes,
                })),
              };
            },
          }
        : {}),
      coordinator: chosen.coordinator,
      sessionId,
      ...(chosen.kind === "real" && chosen.config.contextWindow !== null
        ? { contextWindow: chosen.config.contextWindow }
        : {}),
      ...(chosen.kind === "real" ? { initialEvents: chosen.historyEvents } : {}),
      canResumeSession: (id) => canResumeSession(options.dataDirectory, id),
      ...(chosen.kind !== "real"
        ? {}
        : {
            correctCredential: async (secret: string) => {
              if (chosen.coordinator.configurationWaitView() === null) return false;
              const written = await vault.write({
                reference: chosen.config.credentialRef,
                purpose: "provider_api_key",
                secret,
              });
              return written.ok;
            },
          }),
      undoChanges: async () => {
        const snapshots = createSnapshotStore({
          sessionDirectory: path.join(options.dataDirectory, "sessions", "sessions", sessionId),
          workspaceRoot: options.workspaceRoot,
        });
        const runIds = [
          ...new Set(
            (chosen.kind === "real" ? chosen.historyEvents : [])
              .filter((event) => event.payload.kind === "run_started")
              .map((event) => event.runId),
          ),
        ].reverse();
        if (runIds.length === 0) return { ok: false as const, code: "no_snapshots" };
        const undone = await undoSessionChanges({
          store: snapshots,
          workspaceRoot: options.workspaceRoot,
          runIds,
        });
        return undone.ok
          ? { ok: true as const, files: undone.files }
          : { ok: false as const, code: undone.code };
      },
      initDraft: async () => {
        const { createProjectInit } = await import("../adapters/windows/project-init.ts");
        const scanned = await createProjectInit({ workspaceRoot: options.workspaceRoot }).scan();
        if (!scanned.ok) return { ok: false as const, code: scanned.code };
        if (scanned.alreadyExists) return { ok: true as const, alreadyExists: true as const };
        return {
          ok: true as const,
          alreadyExists: false as const,
          preview: {
            path: path.join(options.workspaceRoot, "AGENTS.md"),
            bytes: Buffer.byteLength(scanned.draft, "utf8"),
            detected: scanned.facts.languages,
            head: scanned.draft.split("\n").slice(0, 12).join("\n"),
          },
        };
      },
      initWrite: async () => {
        const { createProjectInit } = await import("../adapters/windows/project-init.ts");
        const scanned = await createProjectInit({ workspaceRoot: options.workspaceRoot }).scan();
        if (!scanned.ok) return { ok: false as const, code: scanned.code };
        if (scanned.alreadyExists) return { ok: false as const, code: "already_exists" };
        const { writeFile } = await import("node:fs/promises");
        try {
          await writeFile(path.join(options.workspaceRoot, "AGENTS.md"), scanned.draft, {
            encoding: "utf8",
            flag: "wx",
          });
          return { ok: true as const };
        } catch (error) {
          const code =
            typeof error === "object" && error !== null && "code" in error ? error.code : null;
          return {
            ok: false as const,
            code: code === "EEXIST" ? "already_exists" : "write_failed",
          };
        }
      },
      sessionCatalog,
    });

    const historicalAttachments =
      chosen.kind === "real" ? attachmentsFromEvents(chosen.historyEvents) : [];
    attachmentStore.preserveHistory(sessionId, historicalAttachments);
    const attachmentWarnings = attachmentAvailabilityWarnings(
      await checkAttachmentAvailability(options.workspaceRoot, historicalAttachments),
    );
    return {
      sessionId,
      controller,
      modelLabel: chosen.kind === "real" ? chosen.config.model : null,
      modeLabel: options.permissionMode,
      contextWindow: chosen.kind === "real" ? chosen.config.contextWindow : null,
      demo: chosen.kind !== "real",
      warnings:
        chosen.kind === "real"
          ? [...chosen.warnings, ...attachmentWarnings]
          : ["尚未配置 Provider，请在设置中填写接口地址、模型和 API Key。"],
    };
  };

  // A Session created in this process may have no events yet, so it is not
  // resumable from disk. Reopening it (for a configuration reload or a switch
  // back) must not be mistaken for an unknown id.
  const liveSessions = new Set<string>([options.sessionId]);
  const openSession = async (requestedId: string | null): Promise<WebSessionRuntime> => {
    // `null` means a new Session; a recorded id that does not resolve is a client
    // mistake, not a new Session, so it fails instead of silently forking history.
    const sessionId = requestedId ?? crypto.randomUUID();
    if (
      requestedId !== null &&
      !liveSessions.has(requestedId) &&
      !(await canResumeSession(options.dataDirectory, requestedId))
    ) {
      throw Object.assign(new Error(`unknown session ${requestedId}`), {
        code: "not_found" as const,
      });
    }
    liveSessions.add(sessionId);
    return assembleSession(sessionId);
  };

  const initial = await assembleSession(options.sessionId);
  const host = createWebSessionHost({ initial, openSession, catalog: sessionCatalog });
  const server = await startWebServer({
    host,
    assets: bundledAssetSource(),
    listen: { hostname: "127.0.0.1", port: options.port ?? 0 },
    attachments: attachmentStore,
    workspaceRoot: options.workspaceRoot,
    capabilities: options.capabilityCatalog,
    ...(options.attachmentProviderPolicies === undefined
      ? {}
      : { attachmentProviderPolicies: options.attachmentProviderPolicies }),
    ...(options.nativePdfMaxBytes === undefined
      ? {}
      : { nativePdfMaxBytes: options.nativePdfMaxBytes }),
    ...(options.onQuit === undefined ? {} : { onQuit: options.onQuit }),
    configuration: {
      read: async (): Promise<WebConfiguration> => {
        const loaded = await configStore.load();
        if (!loaded.ok) return EMPTY_CONFIGURATION;
        const config = readProviderConfig(parseSettings(loaded.value.text));
        if (!config.ok) return EMPTY_CONFIGURATION;
        const key = await vault.read({
          reference: config.value.credentialRef,
          purpose: "provider_api_key",
          revision: 1,
        });
        return {
          configured: true,
          protocol: config.value.protocol,
          baseUrl: config.value.baseUrl,
          model: config.value.model,
          contextWindow: config.value.contextWindow,
          contextWindowSource: config.value.contextWindowSource ?? null,
          reasoningEffort: config.value.reasoningEffort ?? null,
          imageInput: config.value.imageInput ?? null,
          pdfInput: config.value.pdfInput ?? null,
          hasCredential: key.ok,
        };
      },
      configure: async (request: WebConfigRequest): Promise<void> => {
        const loaded = await configStore.load();
        const baseDocument = loaded.ok ? loaded.value : null;
        const current = loaded.ok ? readProviderConfig(parseSettings(loaded.value.text)) : null;
        if (request.apiKey.length === 0 && current !== null && current.ok) {
          const route = validateProviderConfig({
            protocol: request.protocol,
            baseUrl: request.baseUrl,
            model: request.model,
            credentialRef: current.value.credentialRef,
          });
          if (
            route.ok &&
            (route.value.protocol !== current.value.protocol ||
              route.value.baseUrl !== current.value.baseUrl)
          ) {
            throw new Error("连接已更改，请重新填写 API Key");
          }
        }
        const draft = {
          protocol: request.protocol,
          baseUrl: request.baseUrl,
          model: request.model,
          apiKey: request.apiKey,
          maxOutputTokens: null,
          credentialRef:
            current !== null && current.ok ? current.value.credentialRef : "provider-main",
          ...(request.contextWindow === undefined ? {} : { contextWindow: request.contextWindow }),
          ...(request.contextWindowSource === undefined
            ? {}
            : { contextWindowSource: request.contextWindowSource }),
          ...(request.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: request.reasoningEffort }),
          ...(request.imageInput === undefined ? {} : { imageInput: request.imageInput }),
          ...(request.pdfInput === undefined ? {} : { pdfInput: request.pdfInput }),
        };
        const saved = await saveSetup({
          draft,
          vault,
          store: configStore,
          baseDocument,
        });
        if (!saved.ok) throw new Error(configurationErrorMessage(saved));
      },
      listModels: async (request: WebModelsRequest): Promise<WebModelsResponse> => {
        try {
          const apiKey = await resolveApiKey(request);
          const result = await fetchModelList({
            protocol: request.protocol,
            baseUrl: request.baseUrl,
            apiKey,
          });
          if (!result.ok) return { ok: false, code: result.code, message: result.code };
          return {
            ok: true,
            models: result.catalog ?? result.models.map((id) => ({ id })),
          };
        } catch (error) {
          const code = error instanceof Error ? error.message : "fetch_failed";
          return { ok: false, code, message: code };
        }
      },
      modelDetails: async (request: WebModelRequest): Promise<WebModelResponse> => {
        try {
          const apiKey = await resolveApiKey(request);
          const result = await fetchModelDetails({
            protocol: request.protocol,
            baseUrl: request.baseUrl,
            model: request.model,
            apiKey,
          });
          if (!result.ok) return { ok: false, code: result.code, message: result.code };
          return { ok: true, model: result.model };
        } catch (error) {
          const code = error instanceof Error ? error.message : "fetch_failed";
          return { ok: false, code, message: code };
        }
      },
    },
  });

  async function resolveApiKey(request: WebModelsRequest): Promise<string> {
    const route = validateProviderConfig({
      protocol: request.protocol,
      baseUrl: request.baseUrl,
      model: "model-list",
      credentialRef: "provider-main",
    });
    if (!route.ok) throw new Error("invalid_connection");
    if (request.apiKey.length > 0) return request.apiKey;
    const loaded = await configStore.load();
    if (!loaded.ok) throw new Error("key_not_configured");
    const config = readProviderConfig(parseSettings(loaded.value.text));
    if (
      !config.ok ||
      config.value.protocol !== route.value.protocol ||
      config.value.baseUrl !== route.value.baseUrl
    ) {
      throw new Error("key_not_configured");
    }
    const stored = await vault.read({
      reference: config.value.credentialRef,
      purpose: "provider_api_key",
      revision: 1,
    });
    if (!stored.ok) throw new Error("key_not_configured");
    return stored.value;
  }

  return {
    url: server.url,
    port: server.port,
    close: async () => {
      // Stop accepting requests and end streams before closing the controller, so
      // an in-flight snapshot cannot see a half-closed Session.
      await server.close();
      await host.close();
    },
  };
}

/**
 * Session records for the sidebar, resolved with the same label precedence the
 * TUI panel uses.
 */
const EMPTY_CONFIGURATION: WebConfiguration = {
  configured: false,
  protocol: null,
  baseUrl: null,
  model: null,
  contextWindow: null,
  contextWindowSource: null,
  reasoningEffort: null,
  imageInput: null,
  pdfInput: null,
  hasCredential: false,
};

function configurationErrorMessage(result: Extract<SaveSetupResult, { ok: false }>): string {
  switch (result.code) {
    case "validation_failed":
      return `配置无效：${result.field ?? result.detail ?? "unknown"}`;
    case "credential_write_failed":
      return result.field === "apiKey" ? "API Key 缺失或保存失败" : "凭据保存失败";
    case "config_conflict":
      return "配置文件已被其他进程修改，请重新打开设置";
    case "config_write_failed":
      return "配置保存失败";
    case "invalid_draft":
      return "配置内容无效";
  }
}

function createWebSessionCatalog(dataDirectory: string): WebSessionCatalog {
  const catalog = () => createSessionCatalog({ dataDirectory });
  return {
    list: async () => {
      const listed = await catalog().list();
      if (!listed.ok) return listed;
      return {
        ok: true as const,
        sessions: listed.sessions
          // A launch-only session has no user input and its derived label is the
          // raw UUID. It is an implementation detail, not a conversation row.
          .filter((entry) => entry.title !== null || sessionLabel(entry) !== entry.sessionId)
          .map((entry) => ({
            sessionId: entry.sessionId,
            label: sessionLabel(entry),
            title: entry.title,
            modifiedAtUtc: entry.modifiedAtUtc,
            bytes: entry.bytes,
          })),
      };
    },
    rename: (sessionId, title) => catalog().rename(sessionId, title),
    remove: (sessionId) => catalog().remove(sessionId),
  };
}

function parseSettings(text: string): unknown {
  const parsed = parseJsonc(text);
  return parsed.ok ? toPlainValue(parsed.value) : {};
}
