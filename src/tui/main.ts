import { type Instance, type RenderOptions, render } from "ink";
import { createElement, type ReactElement } from "react";

import type { Attachment } from "../domain/attachment/attachment.ts";
import { App } from "./app.ts";
import type { TuiController, TuiNavigationRequest } from "./controller.ts";

/**
 * Mount the TUI. A caller must supply a controller wired to a real coordinator;
 * this module performs no tool, network or credential work itself.
 */
export type StartTuiOptions = Readonly<{
  /** Shown in the footer so the active model is always visible. */
  modelLabel?: string;
  modeLabel?: string;
  /** Called when the composer asked to open configuration. */
  onConfigRequest?: (page: "setup" | "model") => void;
  onSessionRequest?: (sessionId: string | null) => void;
  /** Called when the composer asked to draft an AGENTS.md. */
  onInitRequest?: () => void;
  sessionId?: string;
  onCleanupError?: (code: string) => void;
  /**
   * Read clipboard files, an image, or text for Ctrl+V. Absent means paste
   * carries terminal text only.
   */
  readClipboardImage?: () => Promise<
    | Readonly<{ kind: "image"; image: import("../ports/model-provider.ts").ProviderImage }>
    | Readonly<{ kind: "files"; attachments: readonly Attachment[] }>
    | Readonly<{ kind: "text"; text: string }>
    | Readonly<{ kind: "empty" }>
    | Readonly<{ kind: "too_large" }>
    | Readonly<{ kind: "unavailable" }>
  >;
  /** Split very large messages into a text attachment before submission. */
  prepareMessage?: (
    text: string,
  ) => Promise<Readonly<{ text: string; attachments?: readonly Attachment[] }>>;
  /** Resolve attached paths into native media when the model accepts them. */
  prepareAttachments?: (attachments: readonly Attachment[]) => Promise<
    Readonly<{
      images: readonly import("../ports/model-provider.ts").ProviderImage[];
      documents: readonly import("../ports/model-provider.ts").ProviderDocument[];
    }>
  >;
  reserveAttachmentSubmission?: (
    attachments: readonly Attachment[],
  ) => ((accepted: boolean) => Promise<void>) | null;
  /** Validate a path when /attach is typed. */
  onAttachPath?: import("./app.ts").AppProps["onAttachPath"];
  planAttachments?: import("./app.ts").AppProps["planAttachments"];
  trackAttachment?: import("./app.ts").AppProps["trackAttachment"];
  discardAttachments?: import("./app.ts").AppProps["discardAttachments"];
  /** Injected terminal streams/mount for lifecycle verification. */
  mount?: (element: ReactElement, options: RenderOptions) => Pick<Instance, "rerender" | "unmount">;
}>;

export function startTui(
  controller: TuiController,
  options: StartTuiOptions = {},
): { unmount: () => void } {
  const { modelLabel, modeLabel, onConfigRequest } = options;
  let instance: Pick<Instance, "rerender" | "unmount"> | null = null;
  let lastProjection = "";
  let stopped = false;
  let closing = false;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  function unmount(): void {
    if (stopped) return;
    stopped = true;
    if (refreshTimer !== null) clearInterval(refreshTimer);
    instance?.unmount();
  }

  async function closeSession(request: TuiNavigationRequest = { kind: "quit" }): Promise<void> {
    if (closing || stopped) return;
    closing = true;
    try {
      await controller.close();
      unmount();
      if (request.kind === "config") onConfigRequest?.(request.page);
      if (request.kind === "session") options.onSessionRequest?.(request.sessionId);
      if (request.kind === "init") options.onInitRequest?.();
    } catch {
      unmount();
      (options.onCleanupError ?? ((code) => process.stderr.write(`${code}\n`)))(
        "session_cleanup_failed",
      );
    }
  }

  const element = (): ReactElement =>
    createElement(App, {
      view: controller.view(),
      animated: true,
      ...(modelLabel === undefined ? {} : { modelLabel }),
      ...(modeLabel === undefined ? {} : { modeLabel }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      onClosePanel: () => {
        controller.closePanel();
        refresh();
      },
      onCorrectCredential: async (secret) => {
        const saved = (await controller.correctCredential?.(secret)) ?? false;
        refresh();
        return saved;
      },
      ...(options.readClipboardImage === undefined
        ? {}
        : { onPasteImage: options.readClipboardImage }),
      ...(options.onAttachPath === undefined ? {} : { onAttachPath: options.onAttachPath }),
      ...(options.planAttachments === undefined
        ? {}
        : { planAttachments: options.planAttachments }),
      ...(options.trackAttachment === undefined
        ? {}
        : { trackAttachment: options.trackAttachment }),
      ...(options.discardAttachments === undefined
        ? {}
        : { discardAttachments: options.discardAttachments }),
      onMcpAdd: (entry) => {
        void controller.addMcpServer(entry).then(refresh);
      },
      onMcpRemove: (serverId) => {
        void controller.removeMcpServer(serverId).then(refresh);
      },
      onDeleteMemory: (id) => {
        void controller.deleteMemory(id).then(refresh);
      },
      onInitConfirm: () => {
        void controller.confirmInit().then(refresh);
      },
      onSessionResume: (sessionId) => {
        // Resuming replaces the whole Session, so it leaves the TUI the same way
        // /session does rather than mutating the live one.
        void controller.submit(`/session resume ${sessionId}`).then(() => {
          const request = controller.takeNavigationRequest();
          if (request !== null) void closeSession(request);
          else refresh();
        });
      },
      onSessionRename: (sessionId, title) => {
        void controller.renameSession(sessionId, title).then(refresh);
      },
      onSessionDelete: (sessionId) => {
        void controller.deleteSession(sessionId).then(refresh);
      },
      onSubmit: async (text, images, _paths, attachments) => {
        const prepared =
          options.prepareMessage === undefined ? { text } : await options.prepareMessage(text);
        const submittedAttachments = [...(attachments ?? []), ...(prepared.attachments ?? [])];
        const finish =
          submittedAttachments.length === 0
            ? undefined
            : options.reserveAttachmentSubmission?.(submittedAttachments);
        if (finish === null) return false;
        let started = false;
        try {
          const media =
            submittedAttachments.length === 0 || options.prepareAttachments === undefined
              ? undefined
              : await options.prepareAttachments(submittedAttachments);
          const accepted = await controller.submit(
            prepared.text,
            media === undefined ? images : media.images.length === 0 ? undefined : media.images,
            media?.documents.length ? media.documents : undefined,
            submittedAttachments.length === 0 ? undefined : submittedAttachments,
            finish === undefined
              ? undefined
              : () => {
                  started = true;
                  void finish(true);
                },
          );
          const request = controller.takeNavigationRequest();
          if (request !== null) await closeSession(request);
          return finish === undefined ? accepted : started;
        } catch (error) {
          if (!started) throw error;
          return true;
        } finally {
          if (!started) await finish?.(false);
          refresh();
        }
      },
      onApprove: () => {
        void controller.approve().then(refresh);
      },
      onDeny: () => {
        void controller.deny().then(refresh);
      },
      onAnswer: (text) => {
        void controller.answer(text).then(refresh);
      },
      onDeclineQuestion: () => {
        void controller.declineQuestion().then(refresh);
      },
      onCancelRun: () => {
        void controller.cancelRun().then(refresh);
      },
      onQuit: () => {
        void closeSession();
      },
    });

  function refresh(): void {
    if (stopped) return;
    const projection = JSON.stringify(controller.view());
    if (projection === lastProjection) return;
    lastProjection = projection;
    instance?.rerender(element());
  }

  instance = (options.mount ?? render)(element(), {
    exitOnCtrlC: false,
    alternateScreen: true,
  });
  // A suspended Run promise has not settled yet; its recorded waits still need
  // to reach the screen so the user can answer or approve.
  refreshTimer = setInterval(refresh, 100);
  refreshTimer.unref();
  return { unmount };
}
