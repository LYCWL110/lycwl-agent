#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { loadModelsDevCatalog } from "../adapters/network/models-dev-catalog.ts";
import { createSnapshotStore } from "../adapters/persistence/snapshot-store.ts";
import { fetchModelDetails, fetchModelList } from "../adapters/providers/model-list.ts";
import { createConfigStore } from "../adapters/windows/config-store.ts";
import { createFileVault } from "../adapters/windows/file-credential-vault.ts";
import { createSessionCatalog } from "../adapters/windows/session-catalog.ts";
import { supportsNativeInput } from "../domain/attachment/capabilities.ts";
import { resolveAttachmentDelivery } from "../domain/attachment/delivery.ts";
import { parseJsonc, toPlainValue } from "../domain/config/jsonc.ts";
import { readMcpServerEntries } from "../domain/config/mcp-edit.ts";
import type { CatalogModel } from "../domain/config/model-catalog.ts";
import { readProviderConfig } from "../domain/config/provider-config.ts";
import { filterChildEnvironment } from "../domain/process/shell.ts";
import { sessionLabel } from "../domain/session/session-catalog.ts";
import {
  attachmentAvailabilityWarnings,
  attachmentsFromEvents,
  checkAttachmentAvailability,
} from "../services/attachments/attachment-availability.ts";
import { createTuiController } from "../tui/controller.ts";
import { startTui } from "../tui/main.ts";
import { attachmentLimitsFromEnvironment } from "./attachment-limits.ts";
import {
  createAttachmentStore,
  deleteSessionAttachments,
  pruneManagedAttachments,
} from "./attachment-store.ts";
import { loadCapabilityOverrides, mergeCapabilityCatalogs } from "./capability-overrides.ts";
import { hasProvider, startConfigFlow } from "./config-flow.ts";
import { saveMcpChange } from "./mcp-save.ts";
import { permissionModeFromArgs } from "./permission-mode.ts";
import { createClipboardReader, hostPlatform, platformDirectories } from "./platform.ts";
import { presentationFromArgs } from "./presentation-mode.ts";
import { describeSelection, selectRuntime } from "./runtime-selection.ts";
import { SEARCH_CREDENTIAL_REFERENCE, storeSearchKey } from "./search-key.ts";
import { canResumeSession, selectSessionLaunch } from "./session-launch.ts";
import { createTerminalApproval } from "./terminal-approval.ts";
import { undoSessionChanges } from "./undo.ts";
import { launchWeb } from "./web-launch.ts";

/**
 * `lycwl` entry point.
 *
 * The terminal UI is the default. `lycwl web` selects the browser presentation;
 * `--web` remains accepted as an explicit alias for compatibility.
 */
const args = process.argv.slice(2);
const permissionMode = permissionModeFromArgs(args);

if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(
    [
      "lycwl - local coding agent",
      "",
      "Usage:",
      "  lycwl               start the interactive terminal UI",
      "  lycwl web           start the browser UI on 127.0.0.1",
      "  lycwl web --web-port 8787  pin the browser UI port",
      "  lycwl --cli         explicit terminal UI alias",
      "  lycwl --web         explicit browser UI alias",
      "  lycwl --read-only   disable writes, shell, web and MCP; read and local search only",
      "  lycwl --skills      enable the .agents/skills catalog (default off)",
      "  lycwl --resume ID   explicitly continue a recorded conversation",
      "  lycwl --search-key  store or replace the Tavily key (input hidden)",
      "  lycwl --setup       show configuration status and file locations",
      "  lycwl --help        show this help",
      "  lycwl --version     show the package version",
      "",
      "A Provider configuration is required before starting a session.",
      "",
      "Writes, shell and web are enabled by default. Every write, command and",
      "web_fetch still needs its own approval. Provider-native search runs inside",
      "the model request without a separate query approval. An approved command",
      `runs with your full ${hostPlatform === "linux" ? "Linux" : "Windows"} user permissions: v1 has no sandbox.`,
      "Web search uses the provider's built-in tool for Anthropic Messages and",
      "OpenAI Responses. Chat Completions uses Tavily; store its key with --search-key.",
      "",
      "Skills are disabled unless --skills is given; enabling them grants no",
      "read permission beyond ordinary file access.",
      "",
      "--write and --shell are accepted for compatibility but ignored. Use",
      "--read-only to opt out of writes, process execution, web and MCP access.",
      "",
      "The browser UI binds 127.0.0.1 only and grants the browser the same",
      "authority as this terminal. Run `lycwl web` to start it.",
      "",
    ].join("\n"),
  );
  process.exit(0);
}

if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("lycwl-agent 0.1.0\n");
  process.exit(0);
}

const directories = platformDirectories();
const dataDirectory = directories.state;
const configStore = createConfigStore({ directory: directories.config });
const vault = createFileVault({ directory: directories.config });

if (args.includes("--search-key")) {
  const stored = await storeSearchKey({ vault });
  process.exit(stored.ok ? 0 : 1);
}
/**
 * Clipboard reader for Ctrl+V.
 *
 * Created once because it only holds configuration; each read spawns its own
 * short-lived child process. The environment goes through the shared filter like
 * every other child.
 */
const clipboardReader = createClipboardReader({
  environment: (() => {
    const inherited: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value !== undefined) inherited[name] = value;
    }
    return filterChildEnvironment(inherited, {}, { platform: hostPlatform }).environment as Record<
      string,
      string
    >;
  })(),
});

if (args.includes("--setup")) {
  process.stdout.write(`${(await describeConfiguration(await configStore.load())).join("\n")}\n`);
  process.exit(0);
}

const capabilityCatalog = mergeCapabilityCatalogs(
  await loadModelsDevCatalog({
    cacheFile: path.join(dataDirectory, "models-dev.json"),
  }),
  await loadCapabilityOverrides(directories.config),
);
const attachmentLimits = attachmentLimitsFromEnvironment(process.env);
// Expired managed copies are removed at launch even if this Session never uploads
// another file; deletion errors must not prevent the UI from starting.
await pruneManagedAttachments(process.cwd(), attachmentLimits.ttlMs, Date.now()).catch(
  () => undefined,
);

if (permissionMode === "full" && (args.includes("--write") || args.includes("--shell"))) {
  process.stderr.write(
    "note: --write and --shell are ignored; writes and shell are enabled by default. Use --read-only to opt out.\n",
  );
}

const launch = selectSessionLaunch(args);
if (!launch.ok) {
  process.stderr.write(`${launch.message}\n`);
  process.exit(1);
}
let sessionId = launch.sessionId;

const webMode = presentationFromArgs(args) === "web";
const webPort = parseWebPort(args);
if (webPort === undefined) {
  process.stderr.write("--web-port needs a valid port between 0 and 65535\n");
  process.exit(1);
}

if (!webMode && !process.stdin.isTTY) {
  process.stderr.write(
    [
      "lycwl requires an interactive terminal.",
      "Ink cannot enable raw mode on a piped or background stdin.",
      "Use `lycwl web` to serve the same Session to a browser instead.",
      "",
    ].join("\n"),
  );
  process.exit(1);
}

// First-time setup: when no Provider is configured there is nothing to run, so the
// setup is shown instead of starting without a configured Provider.
const configureFirst = !(await hasProvider(configStore));

if (configureFirst) {
  if (webMode) {
    // The browser shows the configuration form once it connects.
    process.stderr.write(
      [
        "no Provider is configured yet",
        "open the printed URL and fill in the endpoint, model and API key in the setup form",
        "",
      ].join("\n"),
    );
  } else {
    process.stderr.write(
      [
        "mode: setup",
        "no Provider is configured yet",
        "enter an endpoint, model and API key, then press enter to save",
        "",
      ].join("\n"),
    );
    const flow = startConfigFlow({
      discoverContextOnSelection: true,
      fetchModels: fetchModelsForBrowser,
      fetchModel: fetchModelDetails,
      configStore,
      vault,
      workspaceRoot: process.cwd(),
      dataDirectory,
      onReady: (lines) => {
        process.stderr.write(`${lines.join("\n")}\n\n`);
      },
      onDiscard: () => {
        process.stderr.write("setup discarded; nothing was written\n");
      },
    });
    if ((await flow.done) === "discarded") process.exit(0);
  }
}

process.stderr.write(`${launch.mode === "new" ? "new" : "resuming"} session ${sessionId}\n`);

// Reopen configuration from inside the Session. The browser replaces the app,
// so the app is unmounted first and the flow rebuilds this same Session afterwards.
function openConfig(initialPage: "setup" | "model" = "setup"): void {
  const flow = startConfigFlow({
    discoverContextOnSelection: true,
    initialPage,
    fetchModels: fetchModelsForBrowser,
    fetchModel: fetchModelDetails,
    configStore,
    vault,
    workspaceRoot: process.cwd(),
    dataDirectory,
    onReady: (lines) => {
      process.stderr.write(`${lines.join("\n")}\n\n`);
      startSession();
    },
    onDiscard: () => {
      process.stderr.write("configuration unchanged\n");
      startSession();
    },
  });
  void flow.done;
}

/**
 * Fetch the provider's model list for the configuration browser.
 *
 * This is the one place a configuration-time network request happens. A failure
 * returns a typed failure so the browser can distinguish it from an empty list.
 */
async function fetchModelsForBrowser(input: {
  protocol: string;
  baseUrl: string;
  apiKey: string;
}): Promise<readonly (string | CatalogModel)[] | Readonly<{ ok: false; code: string }>> {
  const result = await fetchModelList({
    protocol: input.protocol as never,
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
  });
  return result.ok ? (result.catalog ?? result.models) : result;
}

async function startSession(): Promise<void> {
  const loadedNow = await configStore.load();
  const current = loadedNow.ok ? parseSettings(loadedNow.value.text) : null;
  const chosen = await selectRuntime({
    workspaceRoot: process.cwd(),
    dataDirectory: directories.config,
    stateDirectory: dataDirectory,
    settings: current,
    hasSettings: loadedNow.ok,
    enableWrites: permissionMode === "full",
    enableSkills: args.includes("--skills"),
    enableProcesses: permissionMode === "full",
    enableWeb: permissionMode === "full",
    readOnly: permissionMode === "read-only",
    sessionId,
    // A declared MCP server must be approved before its process is spawned, which
    // is before the TUI exists. This gate is denial-by-default and is not remembered
    // across launches.
    ...(current === null
      ? {}
      : {
          mcpApprovals: createTerminalApproval({
            write: (text) => process.stderr.write(`${text}\n`),
          }),
        }),
  });
  if (chosen.kind !== "real") {
    process.stderr.write(
      "Provider configuration is required. Run `lycwl --setup` to see the configuration paths.\n",
    );
    process.exit(1);
  }
  const attachmentWarnings = attachmentAvailabilityWarnings(
    await checkAttachmentAvailability(attachmentsFromEvents(chosen.historyEvents)),
  );
  if (attachmentWarnings.length > 0) process.stderr.write(`${attachmentWarnings.join("\n")}\n\n`);
  process.stderr.write(`${describeSelection(chosen).join("\n")}\n\n`);
  startTui(
    createTuiController({
      ...(chosen.kind === "real" ? { memory: chosen.memory } : {}),
      workspaceRoot: process.cwd(),
      ...(args.includes("--skills")
        ? {
            skillCatalog: async () => {
              const { createSkillDiscovery } = await import(
                "../adapters/windows/skill-discovery.ts"
              );
              const discovery = createSkillDiscovery({ workspaceRoot: process.cwd() });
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
      canResumeSession: (id) => canResumeSession(dataDirectory, id),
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
          sessionDirectory: path.join(dataDirectory, "sessions", "sessions", sessionId),
          workspaceRoot: process.cwd(),
        });
        // Runs that changed files, newest first: undo walks back from the most
        // recent so a revert restores the state before this Session began.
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
          workspaceRoot: process.cwd(),
          runIds,
        });
        return undone.ok
          ? { ok: true as const, files: undone.files }
          : { ok: false as const, code: undone.code };
      },
      initDraft: async () => {
        const { createProjectInit } = await import("../adapters/windows/project-init.ts");
        const scanned = await createProjectInit({ workspaceRoot: process.cwd() }).scan();
        if (!scanned.ok) return { ok: false as const, code: scanned.code };
        if (scanned.alreadyExists) return { ok: true as const, alreadyExists: true as const };
        return {
          ok: true as const,
          alreadyExists: false as const,
          preview: {
            path: path.join(process.cwd(), "AGENTS.md"),
            bytes: Buffer.byteLength(scanned.draft, "utf8"),
            detected: scanned.facts.languages,
            head: scanned.draft.split("\n").slice(0, 12).join("\n"),
          },
        };
      },
      initWrite: async () => {
        const { createProjectInit } = await import("../adapters/windows/project-init.ts");
        const scanned = await createProjectInit({ workspaceRoot: process.cwd() }).scan();
        if (!scanned.ok) return { ok: false as const, code: scanned.code };
        if (scanned.alreadyExists) return { ok: false as const, code: "already_exists" };
        try {
          // `wx` fails when the file appeared between the scan and the write, which is
          // a conflict rather than a write error.
          await writeFile(path.join(process.cwd(), "AGENTS.md"), scanned.draft, {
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
      sessionCatalog: {
        list: async () => {
          const listed = await createSessionCatalog({ dataDirectory }).list();
          if (!listed.ok) return listed;
          return {
            ok: true as const,
            sessions: listed.sessions.map((entry) => ({
              sessionId: entry.sessionId,
              // The label is derived here, once, so the panel never reimplements the
              // precedence rule and a rename cannot disagree with it.
              label: sessionLabel(entry),
              title: entry.title,
              modifiedAtUtc: entry.modifiedAtUtc,
              bytes: entry.bytes,
            })),
          };
        },
        rename: (sessionId, title) =>
          createSessionCatalog({ dataDirectory }).rename(sessionId, title),
        remove: async (sessionId) => {
          const result = await createSessionCatalog({ dataDirectory }).remove(sessionId);
          if (result.ok)
            await deleteSessionAttachments(process.cwd(), sessionId).catch(() => undefined);
          return result;
        },
      },
      mcpServers: async () => {
        const loaded = await configStore.load();
        if (!loaded.ok) return { ok: false as const, code: loaded.code };
        const parsed = parseJsonc(loaded.value.text);
        if (!parsed.ok) return { ok: false as const, code: "config_invalid" };
        return {
          ok: true as const,
          servers: readMcpServerEntries(loaded.value.text).map((entry) => ({
            serverId: entry.serverId,
            command: entry.command,
            args: entry.args,
          })),
        };
      },
      mcpChange: async (change) => {
        const saved = await saveMcpChange({
          store: configStore,
          ...(change.add === undefined ? {} : { add: { ...change.add, environment: {} } }),
          ...(change.remove === undefined ? {} : { remove: change.remove }),
        });
        if (!saved.ok) return { ok: false as const, code: saved.code };
        return {
          ok: true as const,
          servers: saved.entries.map((entry) => ({
            serverId: entry.serverId,
            command: entry.command,
            args: entry.args,
          })),
        };
      },
    }),
    {
      ...(chosen.kind === "real" ? { modelLabel: chosen.config.model } : {}),
      readClipboardImage: async () => {
        const result = await clipboardReader.readImage();
        if (result.kind !== "image") return result;
        try {
          const store = createAttachmentStore({
            workspaceRoot: process.cwd(),
            ...attachmentLimits,
          });
          const extension = result.image.mediaType.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
          const attachment = await store.upload(
            {
              name: `clipboard-${crypto.randomUUID()}.${extension}`,
              mediaType: result.image.mediaType,
              base64: result.image.base64,
            },
            sessionId,
          );
          return {
            ...result,
            attachment,
            delivery: resolveAttachmentDelivery({
              attachment,
              protocol: chosen.kind === "real" ? chosen.config.protocol : null,
              model: chosen.kind === "real" ? chosen.config.model : null,
              catalog: capabilityCatalog,
              nativePdfMaxBytes: attachmentLimits.nativePdfMaxBytes,
            }),
          };
        } catch {
          return result;
        }
      },
      onAttachPath: async (requested) => {
        try {
          const store = createAttachmentStore({
            workspaceRoot: process.cwd(),
            ...attachmentLimits,
          });
          const attachment = await store.fromPath(requested, sessionId);
          return {
            ok: true,
            attachment,
            delivery: resolveAttachmentDelivery({
              attachment,
              protocol: chosen.kind === "real" ? chosen.config.protocol : null,
              model: chosen.kind === "real" ? chosen.config.model : null,
              catalog: capabilityCatalog,
              nativePdfMaxBytes: attachmentLimits.nativePdfMaxBytes,
            }),
          };
        } catch (error) {
          return {
            ok: false,
            message: error instanceof Error ? error.message : "attachment path is invalid",
          };
        }
      },
      imageInputSupported:
        chosen.kind === "real" &&
        supportsNativeInput(
          chosen.config.protocol,
          chosen.config.model,
          "image",
          capabilityCatalog,
        ),
      prepareDocuments: async (paths) => {
        if (chosen.kind !== "real") return [];
        const store = createAttachmentStore({
          workspaceRoot: process.cwd(),
          ...attachmentLimits,
        });
        const documents: import("../ports/model-provider.ts").ProviderDocument[] = [];
        for (const requested of paths) {
          try {
            const attachment = await store.fromPath(requested, sessionId);
            const delivery = resolveAttachmentDelivery({
              attachment,
              protocol: chosen.config.protocol,
              model: chosen.config.model,
              catalog: capabilityCatalog,
              nativePdfMaxBytes: attachmentLimits.nativePdfMaxBytes,
            });
            if (delivery.mode !== "native" || attachment.kind !== "pdf") continue;
            documents.push({
              name: attachment.name,
              mediaType: "application/pdf",
              base64: (
                await store.readBytes(attachment, attachmentLimits.nativePdfMaxBytes)
              ).toString("base64"),
            });
          } catch {
            // The path block remains; read_pdf can handle it on demand.
          }
        }
        return documents;
      },
      modeLabel: permissionMode,
      onConfigRequest: openConfig,
      sessionId,

      onSessionRequest: (requestedId) => {
        sessionId = requestedId ?? crypto.randomUUID();
        process.stderr.write(`${requestedId === null ? "new" : "resuming"} session ${sessionId}\n`);
        void startSession();
      },
    },
  );
}

if (webMode) {
  await startWebSession();
} else {
  void startSession();
}

/**
 * Serve the browser front end instead of mounting Ink.
 *
 * The server keeps the process alive while it runs; Ctrl+C closes it cleanly so
 * no SSE stream is left thinking the agent is still there.
 */
async function startWebSession(): Promise<void> {
  const launched = await launchWeb({
    workspaceRoot: process.cwd(),
    configDirectory: directories.config,
    dataDirectory,
    capabilityCatalog,
    permissionMode,
    enableSkills: args.includes("--skills"),
    sessionId,
    port: webPort ?? null,
    ...(attachmentLimits.quotaBytes === undefined
      ? {}
      : { attachmentQuotaBytes: attachmentLimits.quotaBytes }),
    ...(attachmentLimits.ttlMs === undefined ? {} : { attachmentTtlMs: attachmentLimits.ttlMs }),
    nativePdfMaxBytes: attachmentLimits.nativePdfMaxBytes,
    write: (text) => process.stderr.write(`${text}\n`),
    onQuit: () => process.exit(0),
  });
  process.stderr.write(`web: ${launched.url}\n`);
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void launched.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

/**
 * `null` when --web-port is absent, `undefined` when its value is not a port.
 */
function parseWebPort(values: readonly string[]): number | null | undefined {
  const index = values.indexOf("--web-port");
  if (index === -1) return null;
  const raw = values[index + 1];
  if (raw === undefined || !/^\d{1,5}$/.test(raw)) return undefined;
  const port = Number(raw);
  return port <= 65_535 ? port : undefined;
}

async function describeConfiguration(
  state: Awaited<ReturnType<typeof configStore.load>>,
): Promise<readonly string[]> {
  const lines = [`settings:    ${configStore.filePath}`, `credentials: ${vault.filePath}`];
  if (!state.ok) {
    lines.push("", `status: ${state.code}`, "no Provider is configured");
  } else {
    const provider = readProviderConfig(parseSettings(state.value.text));
    lines.push("", `revision: ${state.value.revision}`);
    lines.push(
      provider.ok
        ? `provider: ${provider.value.protocol} ${provider.value.model} -> ${provider.value.baseUrl}`
        : `provider: invalid (${provider.code}${provider.field === undefined ? "" : `: ${provider.field}`})`,
    );
  }
  const search = await vault.readCurrent(SEARCH_CREDENTIAL_REFERENCE, "search_api_key");
  lines.push(
    search.ok
      ? `search:     configured (${SEARCH_CREDENTIAL_REFERENCE})`
      : search.code === "not_found"
        ? "search:     not configured (run lycwl --search-key)"
        : `search:     unavailable (${search.code})`,
  );
  lines.push("", "credentials are stored unencrypted (ADR-0038)");
  return lines;
}

function parseSettings(text: string): unknown {
  const parsed = parseJsonc(text);
  return parsed.ok ? toPlainValue(parsed.value) : {};
}
