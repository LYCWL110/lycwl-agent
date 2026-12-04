import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createAttachmentStore } from "../../src/bootstrap/attachment-store.ts";
import type { CapabilityCatalog } from "../../src/domain/attachment/capabilities.ts";
import type { TuiViewState } from "../../src/tui/view-model.ts";
import type {
  WebAttachment,
  WebAttachmentService,
  WebConfigRequest,
  WebConfiguration,
  WebConfigurationService,
  WebEvent,
  WebState,
} from "../../src/web/protocol.ts";
import { startWebServer, type WebServerHandle } from "../../src/web/server.ts";
import { WebSessionError } from "../../src/web/session-host.ts";
import {
  createFakeAssetSource,
  createFakeController,
  createFakeHost,
  createFakeRuntime,
  emptyView,
  type FakeAssetSourceHandle,
  type FakeCatalogEntry,
  type FakeControllerHandle,
  type FakeHostHandle,
} from "../fakes/web-session.ts";

/**
 * End-to-end tests for the loopback HTTP + SSE server.
 *
 * Every test starts a real server on port 0 and talks to it over real sockets:
 * the contract here is HTTP behaviour (status codes, headers, streaming), which
 * a mocked request object would not exercise. The Runtime behind it is a fake
 * host, so the expected state is exact rather than "whatever the agent does".
 */

const INDEX_HTML = "<!doctype html><html><body><h1>lycwl</h1></body></html>";
const APP_CSS = "body { color: #111; }";

const ASSET_FILES = {
  "/": { body: INDEX_HTML, contentType: "text/html; charset=utf-8" },
  "/index.html": { body: INDEX_HTML, contentType: "text/html; charset=utf-8" },
  "/app.css": { body: APP_CSS, contentType: "text/css; charset=utf-8" },
} as const;

const DEFAULT_SESSIONS: readonly FakeCatalogEntry[] = [
  {
    sessionId: "session-current",
    label: "current session",
    title: null,
    modifiedAtUtc: "2026-11-28T04:00:00.000Z",
    bytes: 1024,
  },
  {
    sessionId: "session-other",
    label: "another session",
    title: null,
    modifiedAtUtc: "2026-11-27T04:00:00.000Z",
    bytes: 512,
  },
];

const DEFAULT_CONFIGURATION: WebConfiguration = {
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

function fakeConfiguration(
  overrides: Partial<WebConfigurationService> = {},
): WebConfigurationService {
  return {
    read: async () => DEFAULT_CONFIGURATION,
    configure: async () => undefined,
    listModels: async () => ({ ok: true, models: [] }),
    modelDetails: async () => ({ ok: true, model: { id: "model" } }),
    ...overrides,
  };
}

function fakeAttachments(overrides: Partial<WebAttachmentService> = {}): WebAttachmentService {
  return {
    upload: async (request) => ({
      id: "attachment-1",
      name: request.name,
      path: `/workspace/${request.name}`,
      mediaType: request.mediaType,
      bytes: 1,
      kind: request.mediaType === "application/pdf" ? "pdf" : "text",
    }),
    fromPath: async (requested) => ({
      id: "attachment-1",
      name: "attached.txt",
      path: requested,
      mediaType: "text/plain",
      bytes: 1,
      kind: "text",
    }),
    readBytes: async () => Buffer.from("preview"),
    ...overrides,
  };
}

type FixtureOptions = Readonly<{
  view?: Partial<TuiViewState>;
  sessions?: readonly FakeCatalogEntry[];
  switching?: boolean;
  configuration?: WebConfigurationService;
  attachments?: WebAttachmentService;
  capabilities?: CapabilityCatalog;
  workspaceRoot?: string;
  onSwitch?: (
    sessionId: string | null,
  ) => ReturnType<typeof createFakeRuntime> | Promise<ReturnType<typeof createFakeRuntime>>;
}>;

type TestFixture = Readonly<{
  server: WebServerHandle;
  baseUrl: string;
  controller: FakeControllerHandle;
  fakeHost: FakeHostHandle;
  assets: FakeAssetSourceHandle;
  quitCalls: () => number;
}>;

async function startFixture(options: FixtureOptions = {}): Promise<TestFixture> {
  const controller = createFakeController({ view: emptyView(options.view) });
  const initial = createFakeRuntime({
    sessionId: "session-current",
    controller: controller.controller,
  });
  const fakeHost = createFakeHost({
    initial,
    sessions: options.sessions ?? DEFAULT_SESSIONS,
    switching: options.switching ?? false,
    ...(options.onSwitch === undefined ? {} : { onSwitch: options.onSwitch }),
  });
  const assets = createFakeAssetSource(ASSET_FILES);
  let quitCount = 0;
  const server = await startWebServer({
    host: fakeHost.host,
    assets: assets.source,
    listen: { hostname: "127.0.0.1", port: 0 },
    tickMs: 40,
    ...(options.configuration === undefined ? {} : { configuration: options.configuration }),
    ...(options.attachments === undefined ? {} : { attachments: options.attachments }),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    onQuit: () => {
      quitCount += 1;
    },
  });
  return { server, baseUrl: server.url, controller, fakeHost, assets, quitCalls: () => quitCount };
}

async function withFixture(
  run: (fixture: TestFixture) => Promise<void>,
  options: FixtureOptions = {},
): Promise<void> {
  const fixture = await startFixture(options);
  try {
    await run(fixture);
  } finally {
    await fixture.server.close();
    await fixture.fakeHost.host.close();
  }
}

type HttpResult = Readonly<{
  status: number;
  body: unknown;
  headers: Headers;
  text: string;
}>;

type RequestOptions = Readonly<{
  payload?: unknown;
  rawBody?: string;
  headers?: Readonly<Record<string, string>>;
}>;

async function request(
  baseUrl: string,
  method: string,
  pathname: string,
  options: RequestOptions = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { ...options.headers };
  const body =
    options.rawBody ??
    (options.payload === undefined ? undefined : JSON.stringify(options.payload));
  if (body !== undefined && headers["content-type"] === undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // Non-JSON bodies (static files, plain 404s) stay as text.
  }
  return { status: response.status, body: parsed, headers: response.headers, text };
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  assert.equal(typeof value, "object", `${context}: expected an object body`);
  assert.notEqual(value, null, `${context}: expected an object body`);
  return value as Record<string, unknown>;
}

function expectOk(result: HttpResult, context: string): Record<string, unknown> {
  const body = asRecord(result.body, context);
  assert.equal(body["ok"], true, `${context}: expected ok:true`);
  return body;
}

function expectFailure(result: HttpResult, status: number, code: string, context: string): void {
  assert.equal(result.status, status, `${context}: unexpected status`);
  const body = asRecord(result.body, context);
  assert.equal(body["ok"], false, `${context}: expected ok:false`);
  assert.equal(body["code"], code, `${context}: unexpected error code`);
}

type RawResponse = Readonly<{ status: number; body: string }>;

/** A request with a caller-chosen `Host`, which `fetch` refuses to set. */
function requestRaw(
  port: number,
  options: Readonly<{ path: string; method?: string; host: string; body?: string }>,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { Host: options.host };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(options.body);
    }
    const outgoing = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: options.path,
        method: options.method ?? "GET",
        headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    outgoing.on("error", reject);
    if (options.body !== undefined) outgoing.write(options.body);
    outgoing.end();
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type SseStream = Readonly<{
  response: Response;
  events: WebEvent[];
  rawText: () => string;
  waitFor: (
    predicate: (events: readonly WebEvent[]) => boolean,
    timeoutMs?: number,
  ) => Promise<void>;
  close: () => Promise<void>;
  finished: Promise<void>;
}>;

/** Read an SSE stream the way a browser does: parse `data:` frames as they arrive. */
async function openSse(url: string): Promise<SseStream> {
  const aborter = new AbortController();
  const response = await fetch(url, {
    headers: { accept: "text/event-stream" },
    signal: aborter.signal,
  });
  const body = response.body;
  if (body === null) throw new Error("SSE response has no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: WebEvent[] = [];
  let raw = "";
  let buffer = "";

  const finished = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        const chunk = decoder.decode(value, { stream: true });
        raw += chunk;
        buffer += chunk;
        for (let cut = buffer.indexOf("\n\n"); cut >= 0; cut = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice("data:".length).trim();
            if (payload.length > 0) events.push(JSON.parse(payload) as WebEvent);
          }
        }
      }
    } catch {
      // Aborting the fetch closes the stream with an error; that is our own close().
    }
  })();

  async function waitFor(
    predicate: (events: readonly WebEvent[]) => boolean,
    timeoutMs = 3000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (predicate(events)) return;
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for an SSE frame (received ${events.length})`);
      }
      await delay(5);
    }
  }

  async function close(): Promise<void> {
    aborter.abort();
    try {
      await reader.cancel();
    } catch {
      // The stream may already be finished.
    }
    await finished;
  }

  return { response, events, rawText: () => raw, waitFor, close, finished };
}

const PENDING_APPROVAL: Partial<TuiViewState> = {
  runStatus: "waiting",
  waitingKind: "approval",
  pendingApproval: {
    approvalId: "approval-1",
    toolCallId: "tool-1",
    toolName: "write_file",
    requestVersion: 3,
  },
  pendingApprovalPreview: ["--- a/src/main.ts", "+++ b/src/main.ts"],
};

const PENDING_QUESTION: Partial<TuiViewState> = {
  runStatus: "waiting",
  waitingKind: "question",
  pendingQuestion: {
    questionId: "question-1",
    toolCallId: "tool-2",
    question: "Which file should I change?",
    answerType: "text",
    options: [],
    multiple: false,
    allowFreeText: true,
    requestVersion: 2,
  },
};

describe("web server: state and static assets", () => {
  it("projects the current controller state at /api/state", async () => {
    await withFixture(async ({ baseUrl }) => {
      const result = await request(baseUrl, "GET", "/api/state");
      assert.equal(result.status, 200);
      const state = expectOk(result, "state")["state"] as WebState;
      assert.equal(state.sessionId, "session-current");
      assert.equal(state.runStatus, "idle");
      assert.equal(state.modelLabel, "deepseek-v4.1-flash");
      assert.deepEqual(
        state.sessionList.map((entry) => [entry.sessionId, entry.current]),
        [
          ["session-current", true],
          ["session-other", false],
        ],
      );
    });
  });

  it("serves the client at /", async () => {
    await withFixture(async ({ baseUrl }) => {
      const result = await request(baseUrl, "GET", "/");
      assert.equal(result.status, 200);
      assert.match(result.headers.get("content-type") ?? "", /^text\/html/u);
      assert.match(result.text, /<h1>lycwl<\/h1>/u);
    });
  });

  it("serves static assets with their content type", async () => {
    await withFixture(async ({ baseUrl }) => {
      const result = await request(baseUrl, "GET", "/app.css");
      assert.equal(result.status, 200);
      assert.match(result.headers.get("content-type") ?? "", /^text\/css/u);
      assert.equal(result.text, APP_CSS);
    });
  });

  it("falls back to the SPA index only for extensionless paths", async () => {
    await withFixture(async ({ baseUrl, assets }) => {
      for (const pathname of ["/settings", "/some/deep/route"]) {
        const result = await request(baseUrl, "GET", pathname);
        assert.equal(result.status, 200, pathname);
        assert.match(result.text, /<h1>lycwl<\/h1>/u, pathname);
      }
      assert.deepEqual(
        assets.reads.filter((pathname) => pathname === "/"),
        ["/", "/"],
      );
      // A missing file with an extension is a real 404, not a client route.
      const missing = await request(baseUrl, "GET", "/missing.png");
      assert.equal(missing.status, 404);
    });
  });
});

describe("web server: Server-Sent Events", () => {
  it("streams the initial state and pushes the next change", async () => {
    await withFixture(async ({ baseUrl, controller }) => {
      const sse = await openSse(`${baseUrl}/api/events`);
      try {
        assert.match(sse.response.headers.get("content-type") ?? "", /^text\/event-stream/u);
        await sse.waitFor((events) => events.length >= 1);
        const first = sse.events[0];
        assert.equal(first?.type, "state");
        if (first?.type === "state") {
          assert.equal(first.state.sessionId, "session-current");
          assert.equal(first.state.runStatus, "idle");
        }

        controller.patchView({ runStatus: "active" });
        await sse.waitFor((events) =>
          events.some((event) => event.type === "state" && event.state.runStatus === "active"),
        );
        // The stream also tells EventSource how fast to reconnect.
        assert.match(sse.rawText(), /retry: 1000/u);
      } finally {
        await sse.close();
      }
    });
  });

  it("does not push a frame when the view has not changed", async () => {
    await withFixture(async ({ baseUrl }) => {
      const sse = await openSse(`${baseUrl}/api/events`);
      try {
        await sse.waitFor((events) => events.length >= 1);
        await delay(150);
        assert.equal(sse.events.length, 1);
      } finally {
        await sse.close();
      }
    });
  });
});

describe("web server: messages", () => {
  it("accepts a message with images and forwards both", async () => {
    await withFixture(async ({ baseUrl, controller }) => {
      const images = [{ mediaType: "image/png", base64: "iVBORw0KGgo=" }];
      const result = await request(baseUrl, "POST", "/api/message", {
        payload: { text: "look at this", images },
      });
      assert.equal(result.status, 202);
      expectOk(result, "message");
      assert.deepEqual(controller.calls.submit, [{ text: "look at this", images }]);
    });
  });

  it("rejects a message with an invalid JSON body", async () => {
    await withFixture(async ({ baseUrl, controller }) => {
      const result = await request(baseUrl, "POST", "/api/message", {
        rawBody: "{not json",
        headers: { "content-type": "application/json" },
      });
      expectFailure(result, 400, "bad_request", "invalid json");
      assert.equal(controller.calls.submit.length, 0);
    });
  });

  it("rejects a message without text", async () => {
    await withFixture(async ({ baseUrl, controller }) => {
      const result = await request(baseUrl, "POST", "/api/message", { payload: {} });
      expectFailure(result, 400, "bad_request", "missing text");
      assert.equal(controller.calls.submit.length, 0);
    });
  });
});

describe("web server: approvals and questions", () => {
  it("allows a pending approval through the controller", async () => {
    await withFixture(
      async ({ baseUrl, controller }) => {
        const result = await request(baseUrl, "POST", "/api/approval", {
          payload: { decision: "allow" },
        });
        assert.equal(result.status, 200);
        expectOk(result, "approval allow");
        assert.equal(controller.calls.approve, 1);
        assert.equal(controller.calls.deny, 0);
      },
      { view: PENDING_APPROVAL },
    );
  });

  it("denies a pending approval through the controller", async () => {
    await withFixture(
      async ({ baseUrl, controller }) => {
        const result = await request(baseUrl, "POST", "/api/approval", {
          payload: { decision: "deny" },
        });
        assert.equal(result.status, 200);
        expectOk(result, "approval deny");
        assert.equal(controller.calls.deny, 1);
        assert.equal(controller.calls.approve, 0);
      },
      { view: PENDING_APPROVAL },
    );
  });

  it("rejects an approval when nothing is pending", async () => {
    await withFixture(async ({ baseUrl, controller }) => {
      const result = await request(baseUrl, "POST", "/api/approval", {
        payload: { decision: "allow" },
      });
      expectFailure(result, 409, "conflict", "approval idle");
      assert.equal(controller.calls.approve, 0);
    });
  });

  it("answers a pending question through the controller", async () => {
    await withFixture(
      async ({ baseUrl, controller }) => {
        const result = await request(baseUrl, "POST", "/api/question", {
          payload: { text: "src/main.ts" },
        });
        assert.equal(result.status, 200);
        expectOk(result, "question answer");
        assert.deepEqual(controller.calls.answer, ["src/main.ts"]);
      },
      { view: PENDING_QUESTION },
    );
  });

  it("declines a pending question through the controller", async () => {
    await withFixture(
      async ({ baseUrl, controller }) => {
        const result = await request(baseUrl, "POST", "/api/question/decline");
        assert.equal(result.status, 200);
        expectOk(result, "question decline");
        assert.equal(controller.calls.declineQuestion, 1);
      },
      { view: PENDING_QUESTION },
    );
  });

  it("rejects an answer and a decline when no question is pending", async () => {
    await withFixture(async ({ baseUrl, controller }) => {
      const answered = await request(baseUrl, "POST", "/api/question", {
        payload: { text: "src/main.ts" },
      });
      expectFailure(answered, 409, "conflict", "question idle");
      const declined = await request(baseUrl, "POST", "/api/question/decline");
      expectFailure(declined, 409, "conflict", "decline idle");
      assert.deepEqual(controller.calls.answer, []);
      assert.equal(controller.calls.declineQuestion, 0);
    });
  });
});

describe("web server: cancelling runs", () => {
  for (const runStatus of ["active", "waiting"] as const) {
    it(`cancels a ${runStatus} run`, async () => {
      await withFixture(
        async ({ baseUrl, controller }) => {
          const result = await request(baseUrl, "POST", "/api/cancel");
          assert.equal(result.status, 200);
          expectOk(result, "cancel");
          assert.equal(controller.calls.cancelRun, 1);
        },
        { view: { runStatus } },
      );
    });
  }

  it("rejects a cancel when no run is active", async () => {
    await withFixture(async ({ baseUrl, controller }) => {
      const result = await request(baseUrl, "POST", "/api/cancel");
      expectFailure(result, 409, "conflict", "cancel idle");
      assert.equal(controller.calls.cancelRun, 0);
    });
  });
});

describe("web server: configuration and model discovery", () => {
  const currentConfiguration: WebConfiguration = {
    configured: true,
    protocol: "openai_chat",
    baseUrl: "https://api.example.test",
    model: "model-current",
    contextWindow: 128000,
    contextWindowSource: "manual",
    reasoningEffort: "high",
    imageInput: null,
    pdfInput: null,
    hasCredential: true,
  };

  it("reads the current provider settings without the key", async () => {
    await withFixture(
      async ({ baseUrl }) => {
        const result = await request(baseUrl, "GET", "/api/config");
        const body = expectOk(result, "read config");
        assert.deepEqual(body["config"], currentConfiguration);
      },
      {
        configuration: fakeConfiguration({ read: async () => currentConfiguration }),
      },
    );
  });

  it("forwards context and reasoning when saving", async () => {
    let received: WebConfigRequest | undefined;
    await withFixture(
      async ({ baseUrl, fakeHost }) => {
        const result = await request(baseUrl, "POST", "/api/config", {
          payload: {
            protocol: "openai_chat",
            baseUrl: "https://api.example.test",
            model: "model-next",
            apiKey: "",
            contextWindow: 64000,
            contextWindowSource: "manual",
            reasoningEffort: "medium",
          },
        });
        assert.equal(result.status, 200);
        expectOk(result, "save config");
        assert.deepEqual(received, {
          protocol: "openai_chat",
          baseUrl: "https://api.example.test",
          model: "model-next",
          apiKey: "",
          contextWindow: 64000,
          contextWindowSource: "manual",
          reasoningEffort: "medium",
        });
        assert.equal(fakeHost.calls.reloadCurrent, 1);
      },
      {
        configuration: fakeConfiguration({
          configure: async (request) => {
            received = request;
          },
        }),
      },
    );
  });

  it("lists upstream models with their context and reasoning metadata", async () => {
    let received: unknown;
    await withFixture(
      async ({ baseUrl }) => {
        const result = await request(baseUrl, "POST", "/api/models", {
          payload: {
            protocol: "openai_chat",
            baseUrl: "https://api.example.test",
            apiKey: "draft-key",
          },
        });
        const body = expectOk(result, "models");
        assert.deepEqual(body["models"], [
          {
            id: "model-a",
            contextWindow: 128000,
            reasoning: { efforts: ["low", "high"], defaultEffort: "high" },
          },
        ]);
        assert.deepEqual(received, {
          protocol: "openai_chat",
          baseUrl: "https://api.example.test",
          apiKey: "draft-key",
        });
      },
      {
        configuration: fakeConfiguration({
          listModels: async (request) => {
            received = request;
            return {
              ok: true,
              models: [
                {
                  id: "model-a",
                  contextWindow: 128000,
                  reasoning: { efforts: ["low", "high"], defaultEffort: "high" },
                },
              ],
            };
          },
        }),
      },
    );
  });

  it("reads one model's details", async () => {
    let received: unknown;
    await withFixture(
      async ({ baseUrl }) => {
        const result = await request(baseUrl, "POST", "/api/model", {
          payload: {
            protocol: "openai_chat",
            baseUrl: "https://api.example.test",
            model: "model-a",
            apiKey: "draft-key",
          },
        });
        const body = expectOk(result, "model details");
        assert.deepEqual(body["model"], {
          id: "model-a",
          contextWindow: 64000,
          reasoning: { efforts: ["medium"] },
        });
        assert.deepEqual(received, {
          protocol: "openai_chat",
          baseUrl: "https://api.example.test",
          model: "model-a",
          apiKey: "draft-key",
        });
      },
      {
        configuration: fakeConfiguration({
          modelDetails: async (request) => {
            received = request;
            return {
              ok: true,
              model: {
                id: request.model,
                contextWindow: 64000,
                reasoning: { efforts: ["medium"] },
              },
            };
          },
        }),
      },
    );
  });

  it("uploads an attachment into the configured store", async () => {
    await withFixture(
      async ({ baseUrl }) => {
        const result = await request(baseUrl, "POST", "/api/attachments", {
          payload: {
            name: "report.pdf",
            mediaType: "application/pdf",
            base64: "JVBERi0=",
          },
        });
        const body = expectOk(result, "upload attachment");
        const attachment = asRecord(body["attachment"], "attachment");
        assert.equal(attachment["name"], "report.pdf");
        assert.equal(attachment["path"], "/workspace/report.pdf");
        assert.equal(attachment["kind"], "pdf");
      },
      { attachments: fakeAttachments() },
    );
  });

  it("accepts a raw attachment body without client base64", async () => {
    let received: { name: string; mediaType: string; base64: string } | undefined;
    await withFixture(
      async ({ baseUrl }) => {
        const result = await request(baseUrl, "POST", "/api/attachments/raw", {
          rawBody: "raw bytes",
          headers: {
            "x-attachment-name": encodeURIComponent("../notes.txt"),
            "x-attachment-type": "text/plain",
          },
        });
        const body = expectOk(result, "raw attachment");
        assert.equal(asRecord(body["attachment"], "attachment")["name"], "../notes.txt");
        assert.equal(received?.name, "../notes.txt");
        assert.equal(received?.mediaType, "text/plain");
        assert.equal(Buffer.from(received?.base64 ?? "", "base64").toString("utf8"), "raw bytes");
      },
      {
        attachments: fakeAttachments({
          upload: async (request) => {
            received = request;
            return {
              id: "attachment-1",
              name: request.name,
              path: `/workspace/${request.name}`,
              mediaType: request.mediaType,
              bytes: 9,
              kind: "text",
            };
          },
        }),
      },
    );
  });

  it("accepts a resumable chunked upload through open, write and close", async () => {
    const chunks: string[] = [];
    await withFixture(
      async ({ baseUrl }) => {
        const opened = await request(baseUrl, "POST", "/api/attachments/chunk/open", {
          payload: { name: "big.txt", mediaType: "text/plain", size: 10 },
        });
        const openBody = expectOk(opened, "open upload");
        assert.equal(openBody["uploadId"], "upload-1");

        const written = await request(baseUrl, "POST", "/api/attachments/chunk/write", {
          rawBody: "0123456789",
          headers: { "x-upload-id": "upload-1", "x-upload-offset": "0" },
        });
        const writeBody = expectOk(written, "write chunk");
        assert.equal(writeBody["received"], 10);
        assert.deepEqual(chunks, ["0123456789"]);

        const closed = await request(baseUrl, "POST", "/api/attachments/chunk/close", {
          payload: { uploadId: "upload-1" },
        });
        const closeBody = expectOk(closed, "close upload");
        assert.equal(asRecord(closeBody["attachment"], "attachment")["name"], "big.txt");
      },
      {
        attachments: fakeAttachments({
          openUpload: async () => ({ uploadId: "upload-1", received: 0 }),
          writeUpload: async (_uploadId, _offset, data) => {
            chunks.push(Buffer.from(data).toString("utf8"));
            return { received: data.byteLength };
          },
          closeUpload: async () => ({
            id: "attachment-1",
            name: "big.txt",
            path: "/workspace/big.txt",
            mediaType: "text/plain",
            bytes: 10,
            kind: "text",
          }),
        }),
      },
    );
  });

  it("streams a raw attachment when the service supports it", async () => {
    let received = "";
    await withFixture(
      async ({ baseUrl }) => {
        const result = await request(baseUrl, "POST", "/api/attachments/raw", {
          rawBody: "streamed bytes",
          headers: {
            "x-attachment-name": encodeURIComponent("stream.txt"),
            "x-attachment-type": "text/plain",
          },
        });
        const body = expectOk(result, "streamed attachment");
        assert.equal(asRecord(body["attachment"], "attachment")["name"], "stream.txt");
        assert.equal(received, "streamed bytes");
      },
      {
        attachments: fakeAttachments({
          upload: async () => {
            throw new Error("buffered upload must not be used");
          },
          uploadStream: async (upload) => {
            for await (const chunk of upload.stream)
              received += Buffer.from(chunk).toString("utf8");
            return {
              id: "attachment-1",
              name: upload.name,
              path: `/workspace/${upload.name}`,
              mediaType: upload.mediaType,
              bytes: Buffer.byteLength(received),
              kind: "text",
            };
          },
        }),
      },
    );
  });

  it("accepts a workspace path as an attachment", async () => {
    await withFixture(
      async ({ baseUrl }) => {
        const result = await request(baseUrl, "POST", "/api/attachments/path", {
          payload: { path: "/workspace/source.ts" },
        });
        const body = expectOk(result, "path attachment");
        const attachment = asRecord(body["attachment"], "attachment");
        assert.equal(attachment["path"], "/workspace/source.ts");
      },
      { attachments: fakeAttachments() },
    );
  });

  it("reports attach-time delivery for a PDF the model accepts natively", async () => {
    await withFixture(
      async ({ baseUrl }) => {
        const result = await request(baseUrl, "POST", "/api/attachments/path", {
          payload: { path: "/workspace/report.pdf" },
        });
        const body = expectOk(result, "pdf attachment");
        assert.deepEqual(body["delivery"], { mode: "native", reason: "supported" });
      },
      {
        attachments: fakeAttachments({
          fromPath: async (requested) => ({
            id: "attachment-pdf",
            name: "report.pdf",
            path: requested,
            mediaType: "application/pdf",
            bytes: 128,
            kind: "pdf",
          }),
        }),
        configuration: fakeConfiguration({
          read: async () => ({
            ...DEFAULT_CONFIGURATION,
            configured: true,
            protocol: "anthropic_messages",
            model: "pdf-model",
            hasCredential: true,
          }),
        }),
        capabilities: new Map([["pdf-model", new Set(["text", "pdf"] as const)]]),
      },
    );
  });

  it("copies an external path only when the request opts in", async () => {
    let imported: string | undefined;
    await withFixture(
      async ({ baseUrl }) => {
        const refused = await request(baseUrl, "POST", "/api/attachments/path", {
          payload: { path: "/outside/report.txt" },
        });
        assert.equal(refused.status, 400);
        assert.equal(imported, undefined);

        const result = await request(baseUrl, "POST", "/api/attachments/path", {
          payload: { path: "/outside/report.txt", copy: true },
        });
        const body = expectOk(result, "imported attachment");
        assert.equal(asRecord(body["attachment"], "attachment")["name"], "report.txt");
        assert.equal(imported, "/outside/report.txt");
      },
      {
        attachments: fakeAttachments({
          fromPath: async () => {
            throw Object.assign(new Error("outside the workspace"), {
              code: "outside_workspace",
            });
          },
          importCopy: async (requested) => {
            imported = requested;
            return {
              id: "attachment-imported",
              name: "report.txt",
              path: "/workspace/.lycwl/attachments/session-1/report.txt",
              mediaType: "text/plain",
              bytes: 5,
              kind: "text",
              ownership: "managed",
            };
          },
        }),
      },
    );
  });

  it("serves a validated attachment preview", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-preview-"));
    const file = path.join(root, "preview.txt");
    await writeFile(file, "preview", "utf8");
    try {
      await withFixture(
        async ({ baseUrl }) => {
          const result = await request(
            baseUrl,
            "GET",
            `/api/attachments/content?path=${encodeURIComponent(file)}`,
          );
          assert.equal(result.status, 200);
          assert.equal(result.text, "preview");
          assert.match(result.headers.get("content-type") ?? "", /^text\/plain/u);
        },
        { attachments: createAttachmentStore({ workspaceRoot: root }) },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("checks the preview target again after resolving its attachment metadata", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "lycwl-preview-change-"));
    try {
      const root = path.join(base, "workspace");
      const folder = path.join(root, "docs");
      const outside = path.join(base, "outside");
      await mkdir(folder, { recursive: true });
      await mkdir(outside);
      await writeFile(path.join(folder, "preview.txt"), "original");
      await writeFile(path.join(outside, "preview.txt"), "must not be disclosed");
      const store = createAttachmentStore({ workspaceRoot: root });
      await withFixture(
        async ({ baseUrl }) => {
          const result = await request(
            baseUrl,
            "GET",
            "/api/attachments/content?path=docs%2Fpreview.txt",
          );
          assert.equal(result.status, 400);
          assert.equal(asRecord(result.body, "attachment error")["code"], "symbolic_link");
          assert.doesNotMatch(result.text, /must not be disclosed/u);
        },
        {
          attachments: {
            ...store,
            fromPath: async (requested, sessionId) => {
              const attachment = await store.fromPath(requested, sessionId);
              await rename(folder, path.join(root, "old-docs"));
              await symlink(outside, folder, "junction");
              return attachment;
            },
          },
        },
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("lists workspace files for the @ picker and hides ignored directories", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-files-"));
    try {
      await mkdir(path.join(root, "src"), { recursive: true });
      await mkdir(path.join(root, ".git"), { recursive: true });
      await writeFile(path.join(root, "src", "report.txt"), "report", "utf8");
      await writeFile(path.join(root, "src", "other.md"), "other", "utf8");
      await writeFile(path.join(root, ".git", "secret.txt"), "secret", "utf8");
      await withFixture(
        async ({ baseUrl }) => {
          const result = await request(baseUrl, "GET", "/api/files?query=report");
          const body = expectOk(result, "file discovery");
          assert.deepEqual(body["files"], ["src/report.txt"]);
          const all = await request(baseUrl, "GET", "/api/files");
          const allBody = expectOk(all, "all files");
          assert.equal((allBody["files"] as readonly string[]).includes(".git/secret.txt"), false);
        },
        { workspaceRoot: root },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stores a message over one MiB as a text attachment", async () => {
    await withFixture(
      async ({ baseUrl, controller }) => {
        const result = await request(baseUrl, "POST", "/api/message", {
          payload: { text: "x".repeat(1024 * 1024 + 1) },
        });
        assert.equal(result.status, 202);
        const submitted = controller.calls.submit[0];
        assert.match(submitted?.text ?? "", /message saved as a text attachment/u);
      },
      { attachments: fakeAttachments() },
    );
  });

  it("rejects more than ten attachments", async () => {
    await withFixture(
      async ({ baseUrl, controller }) => {
        const result = await request(baseUrl, "POST", "/api/message", {
          payload: {
            text: "too many",
            attachments: Array.from({ length: 11 }, (_, index) => ({
              path: `/workspace/${index}.txt`,
            })),
          },
        });
        assert.equal(result.status, 400);
        assert.equal(controller.calls.submit.length, 0);
      },
      { attachments: fakeAttachments() },
    );
  });

  it("adds attachment paths to the submitted task", async () => {
    const attachment: WebAttachment = {
      id: "attachment-1",
      name: "notes.txt",
      path: "/workspace/notes.txt",
      mediaType: "text/plain",
      bytes: 12,
      kind: "text",
    };
    await withFixture(
      async ({ baseUrl, controller }) => {
        const result = await request(baseUrl, "POST", "/api/message", {
          payload: {
            text: "read the notes",
            attachments: [{ path: attachment.path }],
          },
        });
        assert.equal(result.status, 202);
        const submitted = controller.calls.submit[0];
        assert.equal(submitted?.text.includes("[attached files]"), true);
        assert.equal(submitted?.text.includes(attachment.path), true);
      },
      {
        attachments: fakeAttachments({ fromPath: async () => attachment }),
      },
    );
  });

  it("re-checks the configured image override on every send", async () => {
    const image: WebAttachment = {
      id: "image-1",
      name: "image.png",
      path: "/workspace/image.png",
      mediaType: "image/png",
      bytes: 7,
      kind: "image",
    };
    let imageInput: "auto" | "supported" | "unsupported" = "supported";
    await withFixture(
      async ({ baseUrl, controller }) => {
        const payload = { text: "inspect", attachments: [{ path: image.path }] };
        const first = await request(baseUrl, "POST", "/api/message", { payload });
        assert.equal(first.status, 202);
        assert.deepEqual(controller.calls.submit[0]?.images, [
          { mediaType: "image/png", base64: "cHJldmlldw==" },
        ]);

        imageInput = "unsupported";
        const second = await request(baseUrl, "POST", "/api/message", { payload });
        assert.equal(second.status, 202);
        assert.equal(controller.calls.submit[1]?.images, undefined);
        assert.match(controller.calls.submit[1]?.text ?? "", /image\.png/u);
      },
      {
        attachments: fakeAttachments({
          fromPath: async () => image,
          readBytes: async () => Buffer.from("preview"),
        }),
        configuration: fakeConfiguration({
          read: async () => ({
            ...DEFAULT_CONFIGURATION,
            configured: true,
            protocol: "anthropic_messages",
            model: "unknown-model",
            hasCredential: true,
            imageInput,
          }),
        }),
      },
    );
  });

  it("rechecks the configured model on send and keeps the image path after capability changes", async () => {
    let model = "vision-model";
    let reads = 0;
    const image: WebAttachment = {
      id: "image-1",
      name: "image.png",
      path: "/workspace/image.png",
      mediaType: "image/png",
      bytes: 3,
      kind: "image",
    };
    await withFixture(
      async ({ baseUrl, controller }) => {
        const payload = { text: "inspect", attachments: [{ path: image.path }] };
        const stale = await request(baseUrl, "POST", "/api/message", {
          payload: { ...payload, sessionId: "a-previous-session" },
        });
        assert.equal(stale.status, 409);
        assert.equal(controller.calls.submit.length, 0);
        const native = await request(baseUrl, "POST", "/api/message", { payload });
        assert.equal(native.status, 202);
        assert.deepEqual(controller.calls.submit[0]?.images, [
          {
            mediaType: "image/png",
            base64: "UE5H",
          },
        ]);
        model = "unknown-model";
        const fallback = await request(baseUrl, "POST", "/api/message", {
          payload: { ...payload, images: [{ mediaType: "image/png", base64: "UE5H" }] },
        });
        assert.equal(fallback.status, 202);
        assert.equal(controller.calls.submit[1]?.images, undefined);
        assert.ok(controller.calls.submit[1]?.text.includes(image.path));
        assert.equal(reads, 1);
      },
      {
        attachments: fakeAttachments({
          fromPath: async () => image,
          readBytes: async () => {
            reads += 1;
            return Buffer.from("PNG");
          },
        }),
        configuration: fakeConfiguration({
          read: async () => ({
            ...DEFAULT_CONFIGURATION,
            configured: true,
            protocol: "anthropic_messages",
            model,
          }),
        }),
        capabilities: new Map([["vision-model", new Set(["image"] as const)]]),
      },
    );
  });

  it("replans the last image after removing a preceding attachment", async () => {
    const attachments = Array.from({ length: 7 }, (_, index) => ({
      path: `/workspace/${index}.png`,
    }));
    await withFixture(
      async ({ baseUrl, controller }) => {
        const draft = { sessionId: "session-current", attachments };
        const preview = await request(baseUrl, "POST", "/api/attachments/delivery", {
          payload: draft,
        });
        assert.deepEqual(expectOk(preview, "delivery")["deliveries"], [
          ...attachments
            .slice(0, 6)
            .map(({ path }) => ({ path, delivery: { mode: "native", reason: "supported" } })),
          { path: attachments[6]?.path, delivery: { mode: "path", reason: "image_count" } },
        ]);
        const reducedDraft = { ...draft, attachments: attachments.slice(1) };
        const reduced = await request(baseUrl, "POST", "/api/attachments/delivery", {
          payload: reducedDraft,
        });
        assert.deepEqual(
          expectOk(reduced, "reduced delivery")["deliveries"],
          reducedDraft.attachments.map(({ path }) => ({
            path,
            delivery: { mode: "native", reason: "supported" },
          })),
        );
        const sent = await request(baseUrl, "POST", "/api/message", {
          payload: { ...reducedDraft, text: "inspect" },
        });
        assert.equal(sent.status, 202);
        assert.equal(controller.calls.submit[0]?.images?.length, 6);
      },
      {
        attachments: fakeAttachments({
          fromPath: async (requested) => ({
            id: requested,
            name: path.basename(requested),
            path: requested,
            mediaType: "image/png",
            bytes: 1,
            kind: "image",
          }),
          readBytes: async () => Buffer.from("A"),
        }),
        configuration: fakeConfiguration({
          read: async () => ({
            ...DEFAULT_CONFIGURATION,
            configured: true,
            protocol: "anthropic_messages",
            model: "vision",
          }),
        }),
        capabilities: new Map([["vision", new Set(["image"] as const)]]),
      },
    );
  });

  it("keeps shared draft copies and protects a message while its media is being read", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lycwl-web-drafts-"));
    const store = createAttachmentStore({ workspaceRoot: root });
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    try {
      await withFixture(
        async ({ baseUrl, controller }) => {
          const sessionId = "session-current";
          const discard = (draftRefs: unknown[]) =>
            request(baseUrl, "POST", "/api/attachments/discard", {
              payload: { sessionId, draftRefs },
            });
          const add = async (name: string) => {
            const result = await request(baseUrl, "POST", "/api/attachments", {
              payload: { name, mediaType: "image/png", base64: "YQ==" },
            });
            const body = expectOk(result, "upload");
            const file = asRecord(body["attachment"], "attachment")["path"];
            assert.equal(typeof body["draftRef"], "string");
            assert.equal(typeof file, "string");
            return { file: String(file), ref: body["draftRef"] };
          };
          const uploaded = await add("image.png");
          const duplicate = expectOk(
            await request(baseUrl, "POST", "/api/attachments/path", {
              payload: { sessionId, path: uploaded.file },
            }),
            "attach copy",
          );
          expectOk(await discard([uploaded.ref]), "discard first reference");
          assert.equal(await readFile(uploaded.file, "utf8"), "a");
          const extras = await Promise.all([add("one.png"), add("two.png")]);
          expectOk(await discard(extras.map((file) => file.ref)), "clear draft");
          for (const extra of extras)
            await assert.rejects(readFile(extra.file), { code: "ENOENT" });

          const sending = request(baseUrl, "POST", "/api/message", {
            payload: { sessionId, text: "inspect", attachments: [{ path: uploaded.file }] },
          });
          await reading.promise;
          const removing = discard([duplicate["draftRef"]]);
          resume.resolve();
          assert.equal((await sending).status, 202);
          expectOk(await removing, "discard after send");
          assert.equal(controller.calls.submit[0]?.images?.length, 1);
          assert.equal(await readFile(uploaded.file, "utf8"), "a");
        },
        {
          attachments: {
            ...store,
            readBytes: async (...args) => {
              reading.resolve();
              await resume.promise;
              return store.readBytes(...args);
            },
          },
          configuration: fakeConfiguration({
            read: async () => ({
              ...DEFAULT_CONFIGURATION,
              configured: true,
              protocol: "anthropic_messages",
              model: "vision",
            }),
          }),
          capabilities: new Map([["vision", new Set(["image"] as const)]]),
        },
      );
    } finally {
      resume.resolve();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("maps an unsupported model list to a readable error", async () => {
    await withFixture(
      async ({ baseUrl }) => {
        const result = await request(baseUrl, "POST", "/api/models", {
          payload: {
            protocol: "anthropic_messages",
            baseUrl: "https://api.anthropic.test",
            apiKey: "draft-key",
          },
        });
        expectFailure(result, 400, "not_supported", "models unsupported");
        assert.match(result.text, /上游没有提供模型列表接口/u);
      },
      {
        configuration: fakeConfiguration({
          listModels: async () => ({ ok: false, code: "not_supported", message: "not_supported" }),
        }),
      },
    );
  });
});

describe("web server: sessions", () => {
  it("switches to a new Session and reports its id", async () => {
    await withFixture(async ({ baseUrl, fakeHost }) => {
      const result = await request(baseUrl, "POST", "/api/session", {
        payload: { sessionId: null },
      });
      assert.equal(result.status, 200);
      expectOk(result, "session switch");
      assert.deepEqual(fakeHost.calls.switchSession, [null]);
      const stateResult = await request(baseUrl, "GET", "/api/state");
      const state = expectOk(stateResult, "state after switch")["state"] as WebState;
      assert.equal(state.sessionId, "session-fake-1");
    });
  });

  it("reports a switch to an unknown Session as 404", async () => {
    await withFixture(async ({ baseUrl, fakeHost }) => {
      fakeHost.failNextSwitch(new WebSessionError("not_found", "no such session"));
      const result = await request(baseUrl, "POST", "/api/session", {
        payload: { sessionId: "session-missing" },
      });
      expectFailure(result, 404, "not_found", "unknown session");
    });
  });

  it("reports a Session that cannot be opened as 502", async () => {
    await withFixture(async ({ baseUrl, fakeHost }) => {
      fakeHost.failNextSwitch(new WebSessionError("session_open_failed", "provider failed"));
      const result = await request(baseUrl, "POST", "/api/session", {
        payload: { sessionId: "session-broken" },
      });
      expectFailure(result, 502, "session_open_failed", "failed open");
    });
  });

  it("refuses to mutate while a switch is in progress", async () => {
    await withFixture(
      async ({ baseUrl, controller }) => {
        const result = await request(baseUrl, "POST", "/api/message", {
          payload: { text: "too early" },
        });
        expectFailure(result, 409, "conflict", "switching");
        assert.equal(controller.calls.submit.length, 0);
      },
      { switching: true },
    );
  });

  it("renames a Session through the host", async () => {
    await withFixture(async ({ baseUrl, fakeHost }) => {
      const result = await request(baseUrl, "POST", "/api/session/rename", {
        payload: { sessionId: "session-other", title: "Renamed" },
      });
      assert.equal(result.status, 200);
      expectOk(result, "rename");
      assert.deepEqual(fakeHost.calls.renameSession, [
        { sessionId: "session-other", title: "Renamed" },
      ]);
    });
  });

  it("deletes the current Session by switching away first", async () => {
    await withFixture(async ({ baseUrl, fakeHost }) => {
      const removedOther = await request(baseUrl, "POST", "/api/session/delete", {
        payload: { sessionId: "session-other" },
      });
      assert.equal(removedOther.status, 200);
      expectOk(removedOther, "delete other");

      const removedCurrent = await request(baseUrl, "POST", "/api/session/delete", {
        payload: { sessionId: "session-current" },
      });
      assert.equal(removedCurrent.status, 200);
      expectOk(removedCurrent, "delete current");
      assert.deepEqual(fakeHost.calls.switchSession, [null]);
      assert.deepEqual(fakeHost.calls.deleteSession, ["session-other", "session-current"]);
    });
  });
});

describe("web server: security boundaries", () => {
  it("rejects a cross-site POST", async () => {
    await withFixture(async ({ baseUrl, controller }) => {
      const result = await request(baseUrl, "POST", "/api/message", {
        payload: { text: "csrf" },
        headers: { origin: "http://evil.example" },
      });
      expectFailure(result, 403, "forbidden", "cross-site");
      assert.equal(controller.calls.submit.length, 0);
    });
  });

  it("accepts a same-origin POST", async () => {
    await withFixture(async ({ baseUrl }) => {
      const result = await request(baseUrl, "POST", "/api/message", {
        payload: { text: "same origin" },
        headers: { origin: baseUrl },
      });
      assert.equal(result.status, 202);
      expectOk(result, "same-origin");
    });
  });

  it("rejects a request whose Host is not this server", async () => {
    await withFixture(async ({ server }) => {
      const result = await requestRaw(server.port, { path: "/api/state", host: "evil.example" });
      assert.equal(result.status, 403);
      const body = JSON.parse(result.body) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, "forbidden");
    });
  });

  it("rejects an unknown API endpoint with 404", async () => {
    await withFixture(async ({ baseUrl }) => {
      const result = await request(baseUrl, "GET", "/api/nope");
      expectFailure(result, 404, "not_found", "unknown endpoint");
    });
  });

  it("answers a wrong method with 405 and an Allow header", async () => {
    await withFixture(async ({ baseUrl }) => {
      const onMessage = await request(baseUrl, "GET", "/api/message");
      expectFailure(onMessage, 405, "unsupported", "GET message");
      assert.match(onMessage.headers.get("allow") ?? "", /POST/u);

      const onState = await request(baseUrl, "POST", "/api/state", { payload: {} });
      expectFailure(onState, 405, "unsupported", "POST state");
      assert.match(onState.headers.get("allow") ?? "", /GET/u);
    });
  });

  it("runs the quit handler", async () => {
    await withFixture(async ({ baseUrl, quitCalls }) => {
      const result = await request(baseUrl, "POST", "/api/quit");
      assert.equal(result.status, 200);
      expectOk(result, "quit");
      await delay(10);
      assert.equal(quitCalls(), 1);
    });
  });
});

describe("web server: shutdown", () => {
  it("closes the port, ends SSE streams, and tolerates a second close", async () => {
    const fixture = await startFixture();
    const sse = await openSse(`${fixture.baseUrl}/api/events`);
    try {
      await sse.waitFor((events) => events.length >= 1);
      await fixture.server.close();
      await sse.finished;
      await assert.rejects(fetch(`${fixture.baseUrl}/api/state`));
      await fixture.server.close();
    } finally {
      await sse.close();
      await fixture.fakeHost.host.close();
    }
  });
});
