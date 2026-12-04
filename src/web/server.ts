/**
 * Loopback HTTP + SSE server for the browser client.
 *
 * It presents the same Runtime the terminal drives: every command goes through the
 * `TuiController`, and every snapshot is a projection of its state. The browser has
 * no authority of its own, so nothing here executes a tool, decides a permission,
 * or invents transcript text.
 *
 * Security is part of the contract, not an assumption: the socket binds loopback
 * only, the `Host` header must name this server's own port (DNS rebinding),
 * state-changing requests must not carry a foreign `Origin` (cross-site POST), and
 * the JSON body is bounded because images travel base64 inline.
 */
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";

import { isNativeImageType, renderAttachmentBlock } from "../domain/attachment/attachment.ts";
import {
  type AttachmentProviderPolicies,
  type CapabilityCatalog,
  supportsNativeInput,
} from "../domain/attachment/capabilities.ts";
import {
  getAttachmentDeliveryPolicy,
  planAttachmentDelivery,
  resolveAttachmentDelivery,
} from "../domain/attachment/delivery.ts";
import { DEFAULT_NATIVE_PDF_MAX_BYTES } from "../domain/attachment/limits.ts";
import { isContextWindow } from "../domain/config/model-context.ts";
import { INPUT_OVERRIDES, REASONING_EFFORTS } from "../domain/config/provider-config.ts";
import { prepareLongMessage } from "../services/attachments/long-message.ts";
import { prepareAttachmentMedia } from "../services/attachments/prepare-media.ts";
import { classifySensitiveRead } from "../services/permission/workspace-path.ts";
import type { WebAssetSource } from "./assets.ts";
import {
  WEB_IMAGE_MEDIA_TYPES,
  type WebAttachment,
  type WebAttachmentService,
  type WebConfigRequest,
  type WebConfigurationService,
  type WebErrorCode,
  type WebEvent,
  type WebImage,
  type WebModelRequest,
  type WebModelsRequest,
  type WebState,
} from "./protocol.ts";
import { WebSessionError, type WebSessionHost } from "./session-host.ts";
import { toWebState } from "./state.ts";

/** Images travel base64 inline, so the whole body has to fit in one bounded read. */
const MAX_JSON_BODY_BYTES = 24 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const MAX_UPLOAD_CHUNK_BYTES = 512 * 1024;

/** Snapshot sampling cadence: ~8 Hz keeps streaming text legible without flooding. */
const DEFAULT_TICK_MS = 125;
const PING_INTERVAL_MS = 15 * 1000;

/** Loopback names the browser may address, with the server's actual port. */
const LOOPBACK_HOST_NAMES = ["127.0.0.1", "localhost", "[::1]"] as const;

/** Bind names accepted from the launcher; anything else would expose the agent. */
const LOOPBACK_BIND_NAMES: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "0:0:0:0:0:0:0:1",
]);

export type WebServerOptions = Readonly<{
  host: WebSessionHost;
  assets: WebAssetSource;
  listen?: Readonly<{ hostname?: string; port?: number }>;
  tickMs?: number;
  /** Called after the shutdown response is written; the process may then exit. */
  onQuit?: () => void | Promise<void>;
  /** Provider settings and upstream model discovery. */
  configuration?: WebConfigurationService;
  /** Uploaded or path-referenced files attached to a message. */
  attachments?: WebAttachmentService;
  /** Exact model-id input modalities from models.dev, when available. */
  capabilities?: CapabilityCatalog;
  attachmentProviderPolicies?: AttachmentProviderPolicies;
  /** Largest PDF sent to the Provider as a native document block. */
  nativePdfMaxBytes?: number;
  /** Workspace used by the @ file picker. */
  workspaceRoot?: string;
  log?: (message: string) => void;
}>;

export type WebServerHandle = Readonly<{
  port: number;
  url: string;
  close(): Promise<void>;
}>;

export async function startWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const log = options.log ?? (() => undefined);
  const tickMs = normalizeTickMs(options.tickMs);
  const bindHostname = options.listen?.hostname ?? "127.0.0.1";
  const bindPort = options.listen?.port ?? 0;
  if (!LOOPBACK_BIND_NAMES.has(bindHostname.toLowerCase())) {
    throw new Error(`the web server may only bind to a loopback address, not ${bindHostname}`);
  }

  const clients = new Set<Readonly<{ stop(): void }>>();
  let closing: Promise<void> | null = null;

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      log(`web request failed: ${describeError(error)}`);
      if (!response.headersSent) {
        sendFailure(response, 500, "internal", "internal server error");
      } else if (!response.writableEnded) {
        response.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(bindPort, bindHostname, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServer();
    throw new Error("the web server did not report a listening address");
  }
  const port = address.port;
  const url = `http://${formatUrlHost(address.address)}:${port}`;
  const allowedHosts: ReadonlySet<string> = new Set([
    ...LOOPBACK_HOST_NAMES.map((name) => `${name}:${port}`),
    `${formatUrlHost(address.address).toLowerCase()}:${port}`,
  ]);
  // After a successful listen the socket stays up for the process lifetime; an
  // unhandled 'error' here would otherwise terminate the agent.
  server.on("error", (error: Error) => {
    log(`web server error: ${error.message}`);
  });

  const getRoutes: ReadonlyMap<string, ApiHandler> = new Map([
    ["/api/state", handleState],
    ["/api/events", handleEvents],
    ["/api/config", handleReadConfig],
    ["/api/attachments/content", handleAttachmentContent],
    ["/api/files", handleFiles],
  ]);
  const postRoutes: ReadonlyMap<string, ApiHandler> = new Map([
    ["/api/message", handleMessage],
    ["/api/approval", handleApproval],
    ["/api/question", handleQuestion],
    ["/api/question/decline", handleDeclineQuestion],
    ["/api/cancel", handleCancel],
    ["/api/session", handleSession],
    ["/api/session/rename", handleRename],
    ["/api/session/delete", handleDelete],
    ["/api/quit", handleQuit],
    ["/api/config", handleConfig],
    ["/api/models", handleModels],
    ["/api/model", handleModelDetails],
    ["/api/attachments", handleAttachmentUpload],
    ["/api/attachments/raw", handleAttachmentRawUpload],
    ["/api/attachments/path", handleAttachmentPath],
    ["/api/attachments/chunk/open", handleUploadChunkOpen],
    ["/api/attachments/chunk/write", handleUploadChunkWrite],
    ["/api/attachments/chunk/close", handleUploadChunkClose],
    ["/api/attachments/chunk/cancel", handleUploadChunkCancel],
    ["/api/attachments/delivery", handleAttachmentDelivery],
    ["/api/attachments/discard", handleAttachmentDiscard],
  ]);
  /** While a switch runs, the live controller is being replaced: no commands. */
  const mutatingPaths: ReadonlySet<string> = new Set([
    "/api/message",
    "/api/approval",
    "/api/question",
    "/api/question/decline",
    "/api/cancel",
    "/api/session/rename",
    "/api/session/delete",
    "/api/attachments/chunk/open",
    "/api/attachments/chunk/write",
    "/api/attachments/chunk/close",
    "/api/attachments/chunk/cancel",
    "/api/attachments/delivery",
    "/api/attachments/discard",
  ]);

  async function closeServer(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  function isAllowedHost(hostHeader: string | undefined): boolean {
    return hostHeader !== undefined && allowedHosts.has(hostHeader.toLowerCase());
  }

  /**
   * A same-origin or header-less request may change state.
   *
   * `Origin` is only sent by browsers on these methods, so a foreign value is a
   * cross-site request; header-less clients are the documented local tools.
   */
  function isAllowedOrigin(request: IncomingMessage): boolean {
    const method = request.method;
    if (method !== "POST" && method !== "DELETE") return true;
    const origin = request.headers.origin;
    if (origin === undefined) return true;
    const host = request.headers.host;
    return host !== undefined && origin.toLowerCase() === `http://${host.toLowerCase()}`;
  }

  async function currentState(): Promise<WebState> {
    const session = options.host.current();
    const view = session.controller.view();
    const switching = options.host.isSwitching();
    const sessionList = await options.host.listSessions();
    return toWebState({ session, view, sessionList, switching });
  }

  async function attachmentPolicy() {
    const configuration = await options.configuration?.read();
    return getAttachmentDeliveryPolicy(
      configuration?.configured === true ? configuration : null,
      options.capabilities ?? new Map(),
      options.nativePdfMaxBytes ?? DEFAULT_NATIVE_PDF_MAX_BYTES,
      options.attachmentProviderPolicies,
    );
  }

  async function sendAttached(response: ServerResponse, attachment: WebAttachment): Promise<void> {
    const draftRef = options.attachments?.trackDraft?.(attachment);
    const policy = await attachmentPolicy().catch(() => undefined);
    const delivery =
      policy?.model == null ? undefined : resolveAttachmentDelivery({ ...policy, attachment });
    sendJson(response, 200, {
      ok: true,
      attachment,
      ...(delivery === undefined ? {} : { delivery }),
      ...(draftRef === undefined ? {} : { draftRef }),
    });
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!isAllowedHost(request.headers.host)) {
      reject(response, request, 403, "forbidden", "host is not allowed");
      return;
    }
    const parsed = parseUrl(request.url);
    if (parsed === null) {
      reject(response, request, 400, "bad_request", "request url is not valid");
      return;
    }
    if (!isAllowedOrigin(request)) {
      reject(response, request, 403, "forbidden", "origin is not allowed");
      return;
    }
    const { pathname } = parsed;
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      await handleApi(request, response, pathname);
      return;
    }
    await handleStatic(request, response, pathname);
  }

  function handleApi(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const method = request.method ?? "GET";
    const getHandler = getRoutes.get(pathname);
    const postHandler = postRoutes.get(pathname);
    if (getHandler === undefined && postHandler === undefined) {
      request.resume();
      sendFailure(response, 404, "not_found", "unknown endpoint");
      return Promise.resolve();
    }
    if (method === "GET" && getHandler !== undefined) {
      return Promise.resolve(getHandler(request, response));
    }
    if (method === "POST" && postHandler !== undefined) {
      if (mutatingPaths.has(pathname) && options.host.isSwitching()) {
        request.resume();
        sendFailure(response, 409, "conflict", "a session switch is in progress");
        return Promise.resolve();
      }
      return Promise.resolve(postHandler(request, response));
    }
    request.resume();
    const allowed: string[] = [];
    if (getHandler !== undefined) allowed.push("GET");
    if (postHandler !== undefined) allowed.push("POST");
    sendMethodNotAllowed(response, allowed);
    return Promise.resolve();
  }

  async function handleState(_request: IncomingMessage, response: ServerResponse): Promise<void> {
    const state = await currentState();
    sendJson(response, 200, { ok: true, state });
  }

  async function handleReadConfig(
    _request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (options.configuration === undefined) {
      sendFailure(response, 501, "unsupported", "configuration is unavailable");
      return;
    }
    try {
      const config = await options.configuration.read();
      sendJson(response, 200, { ok: true, config });
    } catch {
      sendJson(response, 500, {
        ok: false,
        code: "internal",
        message: "configuration could not be read",
      });
    }
  }

  async function handleConfig(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (options.configuration === undefined) {
      sendFailure(response, 501, "unsupported", "configuration is unavailable");
      return;
    }
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    if (!isConfigRequest(body.value)) {
      sendFailure(response, 400, "bad_request", "invalid configuration");
      return;
    }
    try {
      await options.configuration.configure(body.value);
      if (options.host.reloadCurrent === undefined) {
        throw new Error("configuration reload is unavailable");
      }
      await options.host.reloadCurrent();
      sendJson(response, 200, { ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendFailure(response, 400, "bad_request", message);
    }
  }

  async function handleModels(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (options.configuration === undefined) {
      sendFailure(response, 501, "unsupported", "model discovery is unavailable");
      return;
    }
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    if (!isModelsRequest(body.value)) {
      sendFailure(response, 400, "bad_request", "invalid model request");
      return;
    }
    const result = await options.configuration.listModels(body.value);
    if (result.ok) {
      sendJson(response, 200, result);
      return;
    }
    sendJson(response, 400, {
      ok: false,
      code: result.code,
      message: modelFailureMessage(result.code),
    });
  }

  async function handleModelDetails(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (options.configuration === undefined) {
      sendFailure(response, 501, "unsupported", "model discovery is unavailable");
      return;
    }
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    if (!isModelRequest(body.value)) {
      sendFailure(response, 400, "bad_request", "invalid model request");
      return;
    }
    const result = await options.configuration.modelDetails(body.value);
    if (result.ok) {
      sendJson(response, 200, result);
      return;
    }
    sendJson(response, 400, {
      ok: false,
      code: result.code,
      message: modelFailureMessage(result.code),
    });
  }

  async function handleFiles(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (options.workspaceRoot === undefined) {
      sendFailure(response, 501, "unsupported", "file discovery is unavailable");
      return;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    const query = (url.searchParams.get("query") ?? "").trim().toLowerCase();
    try {
      const files = await listWorkspaceFiles(options.workspaceRoot, query);
      sendJson(response, 200, { ok: true, files });
    } catch {
      sendFailure(response, 500, "internal", "workspace files could not be listed");
    }
  }

  async function handleAttachmentContent(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (options.attachments === undefined) {
      sendFailure(response, 501, "unsupported", "attachments are unavailable");
      return;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    const requested = url.searchParams.get("path");
    if (requested === null || requested.length === 0) {
      sendFailure(response, 400, "bad_request", "path is required");
      return;
    }
    try {
      const attachment = await options.attachments.fromPath(
        requested,
        options.host.current().sessionId,
      );
      if (attachment.bytes > 20 * 1024 * 1024) {
        sendFailure(response, 413, "bad_request", "attachment is too large to preview");
        return;
      }
      const bytes = await options.attachments.readBytes(attachment, 20 * 1024 * 1024);
      const mediaType = attachment.mediaType;
      response.writeHead(200, {
        "Content-Type":
          isNativeImageType(mediaType) || mediaType === "application/pdf"
            ? mediaType
            : attachment.kind === "text"
              ? "text/plain; charset=utf-8"
              : "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(bytes);
    } catch (error) {
      sendAttachmentFailure(response, error);
    }
  }

  async function handleAttachmentUpload(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (options.attachments === undefined) {
      sendFailure(response, 501, "unsupported", "attachments are unavailable");
      return;
    }
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    if (!isAttachmentUpload(body.value)) {
      sendFailure(response, 400, "bad_request", "invalid attachment");
      return;
    }
    try {
      const attachment = await options.attachments.upload(
        body.value,
        options.host.current().sessionId,
      );
      await sendAttached(response, attachment);
    } catch (error) {
      sendAttachmentFailure(response, error);
    }
  }

  async function handleAttachmentRawUpload(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (options.attachments === undefined) {
      sendFailure(response, 501, "unsupported", "attachments are unavailable");
      return;
    }
    const nameHeader = request.headers["x-attachment-name"];
    const typeHeader = request.headers["x-attachment-type"];
    if (typeof nameHeader !== "string" || nameHeader.length === 0) {
      sendFailure(response, 400, "bad_request", "x-attachment-name is required");
      return;
    }
    let name: string;
    try {
      name = decodeURIComponent(nameHeader);
    } catch {
      sendFailure(response, 400, "bad_request", "x-attachment-name is not valid");
      return;
    }
    const mediaType =
      typeof typeHeader === "string" && typeHeader.length > 0
        ? typeHeader
        : "application/octet-stream";
    const uploadStream = options.attachments.uploadStream;
    if (uploadStream !== undefined) {
      try {
        const attachment = await uploadStream(
          { name, mediaType, stream: request },
          options.host.current().sessionId,
        );
        await sendAttached(response, attachment);
      } catch (error) {
        // Stop reading once the writer refused the stream so the response can be
        // written; the connection is not reused after an early rejection.
        request.resume();
        sendAttachmentFailure(response, error);
      }
      return;
    }
    const read = await readBodyBytes(request);
    if (read.kind === "aborted") {
      sendFailure(response, 400, "bad_request", "request body could not be read");
      return;
    }
    if (read.kind === "too_large") {
      sendFailure(response, 413, "bad_request", "attachment is too large");
      return;
    }
    if (read.buffer.length === 0) {
      sendFailure(response, 400, "bad_request", "attachment data is empty");
      return;
    }
    try {
      const attachment = await options.attachments.upload(
        {
          name,
          mediaType,
          base64: read.buffer.toString("base64"),
        },
        options.host.current().sessionId,
      );
      await sendAttached(response, attachment);
    } catch (error) {
      sendAttachmentFailure(response, error);
    }
  }

  async function handleAttachmentPath(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (options.attachments === undefined) {
      sendFailure(response, 501, "unsupported", "attachments are unavailable");
      return;
    }
    const sessionId = options.host.current().sessionId;
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    const record = asRecord(body.value);
    if (record?.["sessionId"] !== undefined && record["sessionId"] !== sessionId) {
      sendFailure(response, 409, "conflict", "the draft belongs to a different session");
      return;
    }
    const requested = record?.["path"];
    if (typeof requested !== "string" || requested.length === 0) {
      sendFailure(response, 400, "bad_request", "path is required");
      return;
    }
    const copy = record?.["copy"] === true;
    const importCopy = options.attachments.importCopy;
    if (copy && importCopy === undefined) {
      sendFailure(response, 501, "unsupported", "external path import is unavailable");
      return;
    }
    try {
      let attachment: WebAttachment;
      if (copy && importCopy !== undefined) {
        try {
          attachment = await options.attachments.fromPath(requested, sessionId);
        } catch (error) {
          // `copy` only widens the policy for outside paths; a symlink or a
          // directory inside the workspace must keep the stricter rejection.
          if ((error as { code?: unknown }).code !== "outside_workspace") throw error;
          attachment = await importCopy(requested, sessionId);
        }
      } else {
        attachment = await options.attachments.fromPath(requested, sessionId);
      }
      await sendAttached(response, attachment);
    } catch (error) {
      sendAttachmentFailure(response, error);
    }
  }

  async function handleUploadChunkOpen(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const service = options.attachments;
    if (service?.openUpload === undefined) {
      sendFailure(response, 501, "unsupported", "chunked uploads are unavailable");
      return;
    }
    const body = await readJsonBody(request);
    if (!body.ok) return sendFailure(response, body.status, body.code, body.message);
    const record = asRecord(body.value);
    const sessionId = options.host.current().sessionId;
    if (record?.["sessionId"] !== undefined && record["sessionId"] !== sessionId) {
      sendFailure(response, 409, "conflict", "the draft belongs to a different session");
      return;
    }
    const name = record?.["name"];
    const mediaType = record?.["mediaType"];
    const size = record?.["size"];
    if (typeof name !== "string" || name.length === 0)
      return sendFailure(response, 400, "bad_request", "name is required");
    if (typeof mediaType !== "string")
      return sendFailure(response, 400, "bad_request", "mediaType is required");
    if (typeof size !== "number")
      return sendFailure(response, 400, "bad_request", "size is required");
    try {
      const opened = await service.openUpload({ name, mediaType, size }, sessionId);
      sendJson(response, 200, { ok: true, ...opened });
    } catch (error) {
      sendAttachmentFailure(response, error);
    }
  }

  async function handleUploadChunkWrite(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const service = options.attachments;
    if (service?.writeUpload === undefined) {
      sendFailure(response, 501, "unsupported", "chunked uploads are unavailable");
      return;
    }
    const uploadId = request.headers["x-upload-id"];
    const rawOffset = request.headers["x-upload-offset"];
    if (typeof uploadId !== "string" || uploadId.length === 0)
      return sendFailure(response, 400, "bad_request", "x-upload-id is required");
    const offset = typeof rawOffset === "string" ? Number(rawOffset) : Number.NaN;
    if (!Number.isSafeInteger(offset) || offset < 0)
      return sendFailure(response, 400, "bad_request", "x-upload-offset is invalid");
    const body = await readBodyBytes(request, MAX_UPLOAD_CHUNK_BYTES);
    if (body.kind === "aborted")
      return sendFailure(response, 400, "bad_request", "upload chunk could not be read");
    if (body.kind === "too_large")
      return sendFailure(response, 413, "bad_request", "upload chunk is too large");
    if (body.buffer.length === 0)
      return sendFailure(response, 400, "bad_request", "upload chunk is empty");
    try {
      const written = await service.writeUpload(
        uploadId,
        offset,
        body.buffer,
        options.host.current().sessionId,
      );
      sendJson(response, 200, { ok: true, ...written });
    } catch (error) {
      sendAttachmentFailure(response, error);
    }
  }

  async function handleUploadChunkClose(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const service = options.attachments;
    if (service?.closeUpload === undefined) {
      sendFailure(response, 501, "unsupported", "chunked uploads are unavailable");
      return;
    }
    const body = await readJsonBody(request);
    if (!body.ok) return sendFailure(response, body.status, body.code, body.message);
    const record = asRecord(body.value);
    const sessionId = options.host.current().sessionId;
    if (record?.["sessionId"] !== undefined && record["sessionId"] !== sessionId) {
      sendFailure(response, 409, "conflict", "the draft belongs to a different session");
      return;
    }
    const uploadId = record?.["uploadId"];
    if (typeof uploadId !== "string" || uploadId.length === 0)
      return sendFailure(response, 400, "bad_request", "uploadId is required");
    try {
      const attachment = await service.closeUpload(uploadId, sessionId);
      await sendAttached(response, attachment);
    } catch (error) {
      sendAttachmentFailure(response, error);
    }
  }

  async function handleUploadChunkCancel(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const service = options.attachments;
    if (service?.cancelUpload === undefined) {
      sendFailure(response, 501, "unsupported", "chunked uploads are unavailable");
      return;
    }
    const body = await readJsonBody(request);
    if (!body.ok) return sendFailure(response, body.status, body.code, body.message);
    const record = asRecord(body.value);
    const uploadId = record?.["uploadId"];
    if (typeof uploadId !== "string" || uploadId.length === 0)
      return sendFailure(response, 400, "bad_request", "uploadId is required");
    await service.cancelUpload(uploadId, options.host.current().sessionId);
    sendJson(response, 200, { ok: true });
  }

  async function handleAttachmentDelivery(request: IncomingMessage, response: ServerResponse) {
    const service = options.attachments;
    const session = options.host.current();
    const body = await readJsonBody(request);
    if (!body.ok) return sendFailure(response, body.status, body.code, body.message);
    const record = asRecord(body.value);
    if (record?.["sessionId"] !== session.sessionId)
      return sendFailure(response, 409, "conflict", "the draft belongs to a different session");
    if (service === undefined)
      return sendFailure(response, 501, "unsupported", "attachments are unavailable");
    const refs = parseAttachmentRefs(record["attachments"]);
    if (!refs.ok) return sendFailure(response, 400, "bad_request", refs.message);
    try {
      const policy = await attachmentPolicy();
      const attachments: WebAttachment[] = [];
      for (const requested of refs.paths)
        attachments.push(await service.fromPath(requested, session.sessionId));
      sendJson(response, 200, {
        ok: true,
        deliveries: planAttachmentDelivery(attachments, policy).map((delivery, index) => ({
          path: refs.paths[index],
          delivery,
        })),
      });
    } catch (error) {
      sendAttachmentFailure(response, error);
    }
  }

  async function handleAttachmentDiscard(request: IncomingMessage, response: ServerResponse) {
    const session = options.host.current();
    const body = await readJsonBody(request);
    if (!body.ok) return sendFailure(response, body.status, body.code, body.message);
    const record = asRecord(body.value);
    if (record?.["sessionId"] !== session.sessionId || options.host.current() !== session)
      return sendFailure(response, 409, "conflict", "the draft belongs to a different session");
    const refs: unknown = record["draftRefs"];
    if (!Array.isArray(refs) || !refs.every((ref) => typeof ref === "string"))
      return sendFailure(response, 400, "bad_request", "draftRefs must be an array of strings");
    await options.attachments?.discardDrafts?.(session.sessionId, refs);
    sendJson(response, 200, { ok: true });
  }

  async function handleEvents(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Build the snapshot before switching protocol so a projection failure can
    // still be answered as an ordinary JSON error.
    const initial = await currentState();
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();

    let closed = false;
    let ticking = false;
    let lastSerialized = JSON.stringify(initial);
    let tickTimer: ReturnType<typeof setInterval> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;

    function stop(): void {
      if (closed) return;
      closed = true;
      if (tickTimer !== null) clearInterval(tickTimer);
      if (pingTimer !== null) clearInterval(pingTimer);
      clients.delete(client);
      if (!response.writableEnded) {
        try {
          response.end();
        } catch {
          // The peer is already gone; there is nothing left to close.
        }
      }
    }

    function writeFrame(frame: string): void {
      if (closed || response.writableEnded) return;
      try {
        response.write(frame);
      } catch (error) {
        log(`sse write failed: ${describeError(error)}`);
        stop();
      }
    }

    async function tick(): Promise<void> {
      if (closed || ticking) return;
      ticking = true;
      try {
        const state = await currentState();
        const serialized = JSON.stringify(state);
        if (serialized === lastSerialized) return;
        lastSerialized = serialized;
        const event: WebEvent = { type: "state", state };
        writeFrame(`data: ${JSON.stringify(event)}\n\n`);
      } catch (error) {
        // A failed projection must not kill the stream; the next tick retries.
        log(`sse state failed: ${describeError(error)}`);
      } finally {
        ticking = false;
      }
    }

    const client = { stop };
    clients.add(client);
    const initialEvent: WebEvent = { type: "state", state: initial };
    writeFrame(`data: ${JSON.stringify(initialEvent)}\n\n`);
    writeFrame("retry: 1000\n\n");
    tickTimer = setInterval(() => {
      void tick();
    }, tickMs);
    pingTimer = setInterval(() => {
      writeFrame(": ping\n\n");
    }, PING_INTERVAL_MS);
    response.on("close", stop);
    response.on("error", stop);
    request.resume();
  }

  async function handleMessage(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session = options.host.current();
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    const record = asRecord(body.value);
    const text = record?.["text"];
    if (record === null || typeof text !== "string") {
      sendFailure(response, 400, "bad_request", "text is required");
      return;
    }
    if (record["sessionId"] !== undefined && record["sessionId"] !== session.sessionId) {
      sendFailure(response, 409, "conflict", "the draft belongs to a different session");
      return;
    }
    const images = parseImages(record["images"]);
    if (!images.ok) {
      sendFailure(response, 400, "bad_request", images.message);
      return;
    }
    const attachmentRefs = parseAttachmentRefs(record["attachments"]);
    if (!attachmentRefs.ok) {
      sendFailure(response, 400, "bad_request", attachmentRefs.message);
      return;
    }
    const policy = await attachmentPolicy();
    const { protocol, model, catalog, providerModels } = policy;
    let finalText = text;
    const resolved: WebAttachment[] = [];
    const attachmentService = options.attachments;
    if (attachmentService !== undefined) {
      try {
        const prepared = await prepareLongMessage(
          text,
          (request, sessionId) => attachmentService.upload(request, sessionId),
          session.sessionId,
        );
        finalText = prepared.text;
        if (prepared.attachment !== undefined) resolved.push(prepared.attachment);
      } catch {
        sendFailure(response, 400, "bad_request", "long message could not be stored");
        return;
      }
    }
    if (attachmentRefs.paths.length > 0) {
      if (options.attachments === undefined) {
        sendFailure(response, 501, "unsupported", "attachments are unavailable");
        return;
      }
      try {
        for (const requested of attachmentRefs.paths) {
          resolved.push(await options.attachments.fromPath(requested, session.sessionId));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "attachment is unavailable";
        sendFailure(response, 400, "bad_request", message);
        return;
      }
    }
    if (resolved.length > MAX_ATTACHMENTS) {
      sendFailure(response, 400, "bad_request", `at most ${MAX_ATTACHMENTS} attachments`);
      return;
    }
    const block = renderAttachmentBlock(resolved);
    if (block !== null)
      finalText = finalText.trim().length === 0 ? block : `${finalText.trim()}\n\n${block}`;
    let inlineImages = images.images;
    if (resolved.some((attachment) => attachment.kind === "image")) {
      // Older composer builds also supplied inline copies of their path attachments.
      inlineImages = undefined;
    } else if (
      inlineImages?.length &&
      protocol !== null &&
      model !== null &&
      options.capabilities !== undefined &&
      !supportsNativeInput(protocol, model, "image", catalog, providerModels, policy.imageInput)
    ) {
      sendFailure(
        response,
        400,
        "bad_request",
        "当前模型未声明图片输入能力；请先上传图片以使用路径附件",
      );
      return;
    }
    const finish =
      resolved.length === 0 ? undefined : options.attachments?.reserveSubmission?.(resolved);
    if (finish === null)
      return sendFailure(response, 409, "conflict", "an attachment was removed from the draft");
    try {
      const media =
        options.attachments === undefined
          ? undefined
          : await prepareAttachmentMedia(resolved, policy, options.attachments.readBytes);
      if (options.host.isSwitching() || options.host.current().controller !== session.controller)
        return sendFailure(
          response,
          409,
          "conflict",
          "session changed while preparing the message",
        );
      const started = resolved.length === 0 ? undefined : Promise.withResolvers<boolean>();
      const run = session.controller.submit(
        finalText,
        media?.images.length ? media.images : inlineImages,
        media?.documents.length ? media.documents : undefined,
        resolved.length === 0 ? undefined : resolved,
        started === undefined
          ? undefined
          : () => {
              void finish?.(true);
              started.resolve(true);
            },
      );
      // Runs continue through SSE. Attachments are acknowledged as soon as their
      // references are stored, even when the Run still needs a user decision.
      void run.then(
        () => started?.resolve(false),
        (error: unknown) => {
          log(`web run failed: ${describeError(error)}`);
          started?.resolve(false);
        },
      );
      if (started !== undefined && !(await started.promise))
        return sendFailure(
          response,
          409,
          "conflict",
          "attachments could not be submitted as a new task",
        );
      sendJson(response, 202, { ok: true });
    } finally {
      await finish?.(false);
    }
  }

  async function handleApproval(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    const record = asRecord(body.value);
    const decision = record?.["decision"];
    if (decision !== "allow" && decision !== "deny") {
      sendFailure(response, 400, "bad_request", "decision must be allow or deny");
      return;
    }
    const controller = options.host.current().controller;
    const view = controller.view();
    const disclosure = view.pendingDisclosure ?? null;
    if (
      view.pendingApproval === null &&
      disclosure === null &&
      view.pendingApprovalPreview === null
    ) {
      sendFailure(response, 409, "conflict", "no approval is pending");
      return;
    }
    const action = decision === "allow" ? controller.approve() : controller.deny();
    void action.catch((error: unknown) => {
      log(`web approval failed: ${describeError(error)}`);
    });
    sendJson(response, 200, { ok: true });
  }

  async function handleQuestion(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    const record = asRecord(body.value);
    const text = record?.["text"];
    if (record === null || typeof text !== "string") {
      sendFailure(response, 400, "bad_request", "text is required");
      return;
    }
    const controller = options.host.current().controller;
    if (controller.view().pendingQuestion === null) {
      sendFailure(response, 409, "conflict", "no question is pending");
      return;
    }
    const answered = controller.answer(text);
    void answered.catch((error: unknown) => {
      log(`web answer failed: ${describeError(error)}`);
    });
    sendJson(response, 200, { ok: true });
  }

  async function handleDeclineQuestion(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    request.resume();
    const controller = options.host.current().controller;
    if (controller.view().pendingQuestion === null) {
      sendFailure(response, 409, "conflict", "no question is pending");
      return;
    }
    const declined = controller.declineQuestion();
    void declined.catch((error: unknown) => {
      log(`web question decline failed: ${describeError(error)}`);
    });
    sendJson(response, 200, { ok: true });
  }

  async function handleCancel(request: IncomingMessage, response: ServerResponse): Promise<void> {
    request.resume();
    const controller = options.host.current().controller;
    const { runStatus } = controller.view();
    if (runStatus !== "active" && runStatus !== "waiting") {
      sendFailure(response, 409, "conflict", "no run is active");
      return;
    }
    const cancelled = controller.cancelRun();
    void cancelled.catch((error: unknown) => {
      log(`web cancel failed: ${describeError(error)}`);
    });
    sendJson(response, 200, { ok: true });
  }

  async function handleSession(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    const record = asRecord(body.value);
    if (record === null) {
      sendFailure(response, 400, "bad_request", "sessionId is required");
      return;
    }
    const sessionId = record["sessionId"];
    if (sessionId !== null && typeof sessionId !== "string") {
      sendFailure(response, 400, "bad_request", "sessionId must be a string or null");
      return;
    }
    try {
      await options.host.switchSession(sessionId);
    } catch (error) {
      if (error instanceof WebSessionError) {
        sendFailure(response, statusForCode(error.code), error.code, error.message);
        return;
      }
      throw error;
    }
    sendJson(response, 200, { ok: true });
  }

  async function handleRename(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    const record = asRecord(body.value);
    const sessionId = record?.["sessionId"];
    if (record === null || typeof sessionId !== "string" || sessionId.length === 0) {
      sendFailure(response, 400, "bad_request", "sessionId is required");
      return;
    }
    const title = record["title"];
    if (title !== null && typeof title !== "string") {
      sendFailure(response, 400, "bad_request", "title must be a string or null");
      return;
    }
    await runSessionOperation(response, () => options.host.renameSession(sessionId, title));
  }

  async function handleDelete(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonBody(request);
    if (!body.ok) {
      sendFailure(response, body.status, body.code, body.message);
      return;
    }
    const record = asRecord(body.value);
    const sessionId = record?.["sessionId"];
    if (record === null || typeof sessionId !== "string" || sessionId.length === 0) {
      sendFailure(response, 400, "bad_request", "sessionId is required");
      return;
    }
    await runSessionOperation(response, async () => {
      if (options.host.current().sessionId === sessionId) {
        await options.host.switchSession(null);
      }
      await options.host.deleteSession(sessionId);
    });
  }

  async function runSessionOperation(
    response: ServerResponse,
    operation: () => Promise<void>,
  ): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (error instanceof WebSessionError) {
        sendFailure(response, statusForCode(error.code), error.code, error.message);
        return;
      }
      throw error;
    }
    sendJson(response, 200, { ok: true });
  }

  async function handleQuit(request: IncomingMessage, response: ServerResponse): Promise<void> {
    request.resume();
    sendJson(response, 200, { ok: true });
    const quit = options.onQuit;
    if (quit === undefined) return;
    try {
      const outcome = quit();
      if (outcome instanceof Promise) {
        void outcome.catch((error: unknown) => {
          log(`quit handler failed: ${describeError(error)}`);
        });
      }
    } catch (error) {
      log(`quit handler failed: ${describeError(error)}`);
    }
  }

  async function handleStatic(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const method = request.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      sendMethodNotAllowed(response, ["GET", "HEAD"]);
      return;
    }
    let asset = await readAsset(pathname);
    if (asset === null && spaEligible(pathname)) asset = await readAsset("/");
    if (asset === null) {
      response.statusCode = 404;
      response.setHeader("Content-Type", "text/plain; charset=utf-8");
      response.setHeader("Cache-Control", "no-store");
      response.end("Not Found");
      return;
    }
    response.statusCode = 200;
    response.setHeader("Content-Type", asset.contentType);
    response.setHeader("Content-Length", String(asset.body.byteLength));
    response.setHeader("Cache-Control", "no-cache");
    if (method === "HEAD") {
      response.end();
      return;
    }
    response.end(asset.body);
  }

  async function readAsset(
    pathname: string,
  ): Promise<Readonly<{ body: Uint8Array; contentType: string }> | null> {
    const asset = await options.assets.read(pathname);
    if (asset !== null) return asset;
    // The asset source serves "/" as index.html; accepting "/index.html" as well
    // keeps a minimal source implementation compatible with the contract.
    return pathname === "/" ? options.assets.read("/index.html") : null;
  }

  function reject(
    response: ServerResponse,
    request: IncomingMessage,
    status: number,
    code: WebErrorCode,
    message: string,
  ): void {
    request.resume();
    sendFailure(response, status, code, message);
  }

  function close(): Promise<void> {
    if (closing !== null) return closing;
    closing = (async () => {
      for (const client of [...clients]) client.stop();
      clients.clear();
      await closeServer();
    })();
    return closing;
  }

  return { port, url, close };
}

type ApiHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void> | void;

type RawBody =
  | Readonly<{ kind: "ok"; buffer: Buffer }>
  | Readonly<{ kind: "too_large" }>
  | Readonly<{ kind: "aborted" }>;

type JsonBody =
  | Readonly<{ ok: true; value: unknown }>
  | Readonly<{ ok: false; status: number; code: WebErrorCode; message: string }>;

type ImageParse =
  | Readonly<{ ok: true; images: readonly WebImage[] | undefined }>
  | Readonly<{ ok: false; message: string }>;

const IMAGE_MEDIA_TYPES: readonly string[] = WEB_IMAGE_MEDIA_TYPES;

async function readJsonBody(request: IncomingMessage): Promise<JsonBody> {
  const read = await readBodyBytes(request);
  if (read.kind === "aborted") {
    return {
      ok: false,
      status: 400,
      code: "bad_request",
      message: "request body could not be read",
    };
  }
  if (read.kind === "too_large") {
    return {
      ok: false,
      status: 413,
      code: "bad_request",
      message: `request body exceeds ${MAX_JSON_BODY_BYTES} bytes`,
    };
  }
  if (read.buffer.length === 0) {
    return { ok: false, status: 400, code: "bad_request", message: "request body is required" };
  }
  try {
    return { ok: true, value: JSON.parse(read.buffer.toString("utf8")) as unknown };
  } catch {
    return {
      ok: false,
      status: 400,
      code: "bad_request",
      message: "request body is not valid JSON",
    };
  }
}

function readBodyBytes(request: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<RawBody> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const settle = (result: RawBody): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    request.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buffer.length;
      if (total > maxBytes) {
        // Stop buffering but leave the stream flowing so the client can finish
        // the upload and read the 413 on the same connection.
        chunks.length = 0;
        settle({ kind: "too_large" });
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => settle({ kind: "ok", buffer: Buffer.concat(chunks) }));
    request.on("error", () => settle({ kind: "aborted" }));
    request.on("aborted", () => settle({ kind: "aborted" }));
  });
}

const FILE_DISCOVERY_SKIP = new Set([".git", ".lycwl", "node_modules", ".hg", ".svn"]);
const pathSeparator = path.sep;

async function listWorkspaceFiles(root: string, query: string): Promise<readonly string[]> {
  const found: string[] = [];
  async function visit(directory: string, relative: string, depth: number): Promise<void> {
    if (depth > 8 || found.length >= 4000) return;
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = `${directory}${pathSeparator}${entry.name}`;
      const next = relative.length === 0 ? entry.name : `${relative}${pathSeparator}${entry.name}`;
      if (entry.isDirectory()) {
        if (FILE_DISCOVERY_SKIP.has(entry.name)) continue;
        await visit(absolute, next, depth + 1);
      } else if (entry.isFile()) {
        if (classifySensitiveRead({ absolutePath: absolute, isDirectory: false }) !== null)
          continue;
        if (query.length === 0 || next.toLowerCase().includes(query)) found.push(next);
        if (found.length >= 4000) return;
      }
    }
  }
  await visit(root, "", 0);
  return found
    .sort((left, right) => {
      const leftName = left.slice(left.lastIndexOf(pathSeparator) + 1);
      const rightName = right.slice(right.lastIndexOf(pathSeparator) + 1);
      const leftStarts = leftName.toLowerCase().startsWith(query) ? 0 : 1;
      const rightStarts = rightName.toLowerCase().startsWith(query) ? 0 : 1;
      return leftStarts - rightStarts || left.length - right.length || left.localeCompare(right);
    })
    .slice(0, 30);
}

function parseImages(value: unknown): ImageParse {
  if (value === undefined) return { ok: true, images: undefined };
  if (!Array.isArray(value)) return { ok: false, message: "images must be an array" };
  const images: WebImage[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { ok: false, message: "each image must be an object" };
    }
    const record = entry as Record<string, unknown>;
    const mediaType = record["mediaType"];
    const base64 = record["base64"];
    if (typeof mediaType !== "string" || !IMAGE_MEDIA_TYPES.includes(mediaType)) {
      return { ok: false, message: "unsupported image mediaType" };
    }
    if (typeof base64 !== "string" || base64.length === 0) {
      return { ok: false, message: "image base64 is required" };
    }
    images.push({ mediaType: mediaType as WebImage["mediaType"], base64 });
  }
  return { ok: true, images };
}

function isAttachmentUpload(value: unknown): value is {
  name: string;
  mediaType: string;
  base64: string;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["name"] === "string" &&
    record["name"].length > 0 &&
    typeof record["mediaType"] === "string" &&
    typeof record["base64"] === "string" &&
    record["base64"].length > 0
  );
}

function parseAttachmentRefs(
  value: unknown,
): Readonly<{ ok: true; paths: readonly string[] }> | Readonly<{ ok: false; message: string }> {
  if (value === undefined) return { ok: true, paths: [] };
  if (!Array.isArray(value)) return { ok: false, message: "attachments must be an array" };
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      return { ok: false, message: "each attachment must be an object" };
    const requested = (entry as Record<string, unknown>)["path"];
    if (typeof requested !== "string" || requested.length === 0)
      return { ok: false, message: "attachment path is required" };
    if (seen.has(requested)) continue;
    seen.add(requested);
    paths.push(requested);
  }
  return { ok: true, paths };
}

function sendAttachmentFailure(response: ServerResponse, error: unknown): void {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "invalid_attachment";
  const received = (error as { received?: unknown } | null)?.received;
  sendJson(response, code === "attachment_too_large" ? 413 : 400, {
    ok: false,
    code,
    message: error instanceof Error ? error.message : "attachment is unavailable",
    ...(typeof received === "number" && Number.isSafeInteger(received) ? { received } : {}),
  });
}

function isConfigRequest(value: unknown): value is WebConfigRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    isProtocol(record["protocol"]) &&
    typeof record["baseUrl"] === "string" &&
    record["baseUrl"].length > 0 &&
    typeof record["model"] === "string" &&
    record["model"].length > 0 &&
    typeof record["apiKey"] === "string" &&
    (record["contextWindow"] === undefined || isContextWindow(record["contextWindow"])) &&
    (record["contextWindowSource"] === undefined ||
      ["upstream", "manual", "default"].includes(String(record["contextWindowSource"]))) &&
    (record["reasoningEffort"] === undefined ||
      (REASONING_EFFORTS as readonly string[]).includes(String(record["reasoningEffort"]))) &&
    (record["imageInput"] === undefined ||
      (INPUT_OVERRIDES as readonly string[]).includes(String(record["imageInput"]))) &&
    (record["pdfInput"] === undefined ||
      (INPUT_OVERRIDES as readonly string[]).includes(String(record["pdfInput"])))
  );
}

function isModelsRequest(value: unknown): value is WebModelsRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    isProtocol(record["protocol"]) &&
    typeof record["baseUrl"] === "string" &&
    record["baseUrl"].length > 0 &&
    typeof record["apiKey"] === "string"
  );
}

function isModelRequest(value: unknown): value is WebModelRequest {
  if (!isModelsRequest(value)) return false;
  const record = value as unknown as Record<string, unknown>;
  return typeof record["model"] === "string" && record["model"].length > 0;
}

function isProtocol(value: unknown): value is WebConfigRequest["protocol"] {
  return value === "anthropic_messages" || value === "openai_chat" || value === "openai_responses";
}

function modelFailureMessage(code: string): string {
  switch (code) {
    case "key_not_configured":
      return "没有可用的 API Key，请先填写";
    case "not_supported":
      return "上游没有提供模型列表接口";
    case "fetch_failed":
      return "获取上游模型失败";
    case "body_not_json":
      return "上游返回了无法解析的响应";
    case "unexpected_shape":
      return "上游模型列表格式不受支持";
    case "model_mismatch":
      return "上游返回的模型与请求不一致";
    case "model_not_found":
      return "上游没有该模型的详情接口";
    case "invalid_model":
      return "模型名称无效";
    default:
      return `获取模型失败（${code}）`;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Single-page-app fallback: only a path that does not name a file can be a route. */
function spaEligible(pathname: string): boolean {
  if (looksLikeTraversal(pathname)) return false;
  const segment = pathname.slice(pathname.lastIndexOf("/") + 1);
  return segment.length > 0 && !segment.includes(".");
}

function looksLikeTraversal(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  if (decoded.includes("\u0000") || decoded.includes("\\")) return true;
  return decoded.split("/").some((segment) => segment === "..");
}

function parseUrl(rawUrl: string | undefined): URL | null {
  try {
    return new URL(rawUrl ?? "/", "http://localhost");
  } catch {
    return null;
  }
}

function statusForCode(code: WebErrorCode): number {
  switch (code) {
    case "bad_request":
      return 400;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "unavailable":
      return 503;
    case "unsupported":
      return 405;
    case "internal":
      return 500;
    case "session_open_failed":
      return 502;
    case "catalog_failed":
      return 502;
  }
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Content-Length", String(Buffer.byteLength(body)));
  response.setHeader("Cache-Control", "no-store");
  response.end(body);
}

function sendFailure(
  response: ServerResponse,
  status: number,
  code: WebErrorCode,
  message: string,
): void {
  sendJson(response, status, { ok: false, code, message });
}

function sendMethodNotAllowed(response: ServerResponse, allowed: readonly string[]): void {
  response.setHeader("Allow", allowed.join(", "));
  sendFailure(response, 405, "unsupported", "method is not allowed");
}

function normalizeTickMs(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_TICK_MS;
}

function formatUrlHost(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
