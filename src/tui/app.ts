import { Box, Text, useInput, usePaste } from "ink";
import { createElement, type ReactElement, useMemo, useRef, useState } from "react";
import {
  type Attachment,
  attachmentKindOf,
  mediaTypeOf,
  renderAttachmentBlock,
} from "../domain/attachment/attachment.ts";
import type { AttachmentDelivery } from "../domain/attachment/delivery.ts";
import type { ProviderImage } from "../ports/model-provider.ts";
import { ActivityIndicator } from "./activity-indicator.ts";
import {
  dragDropPaths,
  editablePath,
  extractMentionPaths,
  removeMentionPaths,
} from "./attachment-mentions.ts";
import {
  Brand,
  cellWidth,
  clipText,
  colorProps,
  useViewport,
  type Viewport,
  wrapText,
} from "./chrome.ts";
import { CommandMenu } from "./command-menu.ts";
import { CredentialScreen } from "./credential-screen.ts";
import { InitPanel } from "./init-panel.ts";
import { LocalPanel } from "./local-panel.ts";
import { McpPanel } from "./mcp-panel.ts";
import { MemoryPanel } from "./memory-panel.ts";
import { type Capabilities, colorFor, detectCapabilities } from "./palette.ts";
import {
  expandPastedBlocks,
  type PastedBlock,
  pasteLabel,
  quoteShellPath,
  shouldFoldPaste,
} from "./paste-blocks.ts";
import { SessionList } from "./session-list.ts";
import { useTerminalWheel } from "./terminal-wheel.ts";
import { characters, editText, type TextEdit } from "./text-edit.ts";
import { TextInput, useComposerRows } from "./text-input.ts";
import { COMPOSER_COMMANDS, commandEnabled, type TuiViewState } from "./view-model.ts";

/**
 * Main TUI layout, following the Miyu reference's structure.
 *
 * The reference's shape, which this reproduces with Ink:
 *
 * - a message area with a per-entry gutter, so a role is visible without reading;
 * - an input box with a **coloured bar on its left edge** carrying the lane accent;
 * - a single footer line: mode label, model, then status on the right;
 * - the same accent colour for the input bar, the mode label and the goal line, so
 *   the corners of the screen agree.
 *
 * Provider activity comes from recorded Runtime events, not inferred reasoning.
 */

const h = createElement;

type ApprovalChoice = "approve" | "deny";

const APPROVAL_PURPOSES: Readonly<Record<string, string>> = {
  shell: "在指定目录运行命令",
  background_start: "在后台启动命令",
  background_stop: "停止后台任务",
  edit_file: "修改文件内容",
  create_file: "创建文件",
  apply_patch: "应用文件补丁",
  delete_path: "删除路径",
  rename_path: "重命名或移动路径",
  read_file: "读取文件内容",
  web_fetch: "获取网页内容",
  web_search: "搜索网络",
};

type DraftAttachment = Readonly<{
  attachment?: Attachment;
  image?: ProviderImage;
  draftRef?: string;
}>;
type PathAttachment = DraftAttachment & Readonly<{ attachment: Attachment }>;

function describeDelivery(delivery: AttachmentDelivery | undefined): string {
  if (delivery === undefined) return "path";
  return delivery.mode === "native" ? "native" : `path (${delivery.reason})`;
}

function summarizeAttachments(
  files: readonly PathAttachment[],
  plan: readonly AttachmentDelivery[] | undefined,
): string | null {
  if (files.length === 0) return null;
  const native = plan?.filter((delivery) => delivery.mode === "native").length;
  const counts = native === undefined ? "" : `${native} native, ${files.length - native} path · `;
  const summary = files
    .map(({ attachment }, index) => {
      const name =
        attachment.name.length > 18 ? `${attachment.name.slice(0, 16)}…` : attachment.name;
      return `${name} ${describeDelivery(plan?.[index])}`;
    })
    .join(", ");
  const label = counts + summary;
  return label.length > 56 ? `${label.slice(0, 55)}…` : label;
}

function fallbackAttachment(requested: string): Attachment {
  const name = requested.split(/[\\/]/u).at(-1) || requested;
  const mediaType = mediaTypeOf(name);
  return {
    id: requested,
    name,
    path: requested,
    mediaType,
    bytes: 0,
    kind: attachmentKindOf(name, mediaType),
    source: "user",
    ownership: "original",
  };
}

export type AppProps = Readonly<{
  view: TuiViewState;
  // biome-ignore lint/suspicious/noConfusingVoidType: Existing submit callbacks may acknowledge without a return value.
  onSubmit: (
    text: string,
    images?: readonly ProviderImage[],
    attachmentPaths?: readonly string[],
    attachments?: readonly Attachment[],
  ) => void | boolean | Promise<undefined | boolean>;
  /** Validate the edited path at submission, before any authorized import. */
  onAttachPath?: (
    path: string,
    copy: boolean,
  ) => Promise<
    | Readonly<{ ok: true; attachment: Attachment }>
    | Readonly<{ ok: false; message: string; outside?: boolean }>
  >;
  planAttachments?: (attachments: readonly Attachment[]) => readonly AttachmentDelivery[];
  trackAttachment?: (attachment: Attachment) => string | undefined;
  discardAttachments?: (refs: readonly string[]) => Promise<void>;
  /**
   * Read clipboard content: files copied in a file manager, an image, or plain
   * text. Absent means Ctrl+V only pastes terminal text, which is what a
   * platform without a clipboard reader gets.
   */
  onPasteImage?: () => Promise<
    | Readonly<{
        kind: "image";
        image: ProviderImage;
        attachment?: Attachment;
      }>
    | Readonly<{ kind: "files"; paths: readonly string[] }>
    | Readonly<{ kind: "text"; text: string }>
    | Readonly<{ kind: "empty" }>
    | Readonly<{ kind: "too_large" }>
    | Readonly<{ kind: "unavailable" }>
  >;
  onApprove: () => void;
  onDeny: () => void;
  onAnswer: (text: string) => void;
  onDeclineQuestion: () => void;
  onCancelRun: () => void;
  onQuit: () => void;
  onClosePanel?: () => void;
  onCorrectCredential?: (secret: string) => Promise<boolean>;
  /** MCP declaration edits; the caller owns the config store write. */
  onMcpAdd?: (
    entry: Readonly<{ serverId: string; command: string; args: readonly string[] }>,
  ) => void;
  onMcpRemove?: (serverId: string) => void;
  /** Forget one saved memory entry. */
  onDeleteMemory?: (id: string) => void;
  /** AGENTS.md draft confirmation. */
  onInitConfirm?: () => void;
  initBusy?: boolean;
  /** Session list actions; the caller owns the disk operations. */
  onSessionResume?: (sessionId: string) => void;
  onSessionRename?: (sessionId: string, title: string | null) => void;
  onSessionDelete?: (sessionId: string) => void;
  sessionId?: string;
  /** Injected so a test can exercise every colour depth. */
  capabilities?: Capabilities;
  /** Model name for the footer; absent hides that segment. */
  modelLabel?: string;
  modeLabel?: string;
  viewport?: Viewport;
  animated?: boolean;
}>;

export function App(props: AppProps): ReactElement {
  const { view } = props;
  const [editor, setEditor] = useState<TextEdit>({ value: "", cursor: 0 });
  /**
   * Focused approval button. Focus is not a reply: the Run stays suspended
   * until Enter confirms the selected action. A new approval starts on Approve
   * for tool calls and on Cancel for sensitive redisclosure.
   */
  const approvalKey =
    view.pendingApproval?.approvalId ?? view.pendingDisclosure?.disclosureId ?? null;
  const approvalDefault: ApprovalChoice =
    view.pendingDisclosure !== null ||
    highRiskApproval(view.pendingApproval?.toolName, view.pendingApprovalPreview)
      ? "deny"
      : "approve";
  const [approvalSelection, setApprovalSelection] = useState<{
    key: string;
    choice: ApprovalChoice;
  } | null>(null);
  const canApprove = view.pendingDisclosure !== null || view.pendingApprovalPreview !== null;
  const selectedApproval: ApprovalChoice =
    approvalKey !== null && approvalSelection?.key === approvalKey
      ? approvalSelection.choice
      : approvalDefault;
  const approvalChoice: ApprovalChoice = canApprove ? selectedApproval : "deny";
  const [draftAttachments, setDraftAttachments] = useState<readonly DraftAttachment[]>([]);
  const [pastedBlocks, setPastedBlocks] = useState<readonly PastedBlock[]>([]);
  const attachmentDraftVersion = useRef(0);
  const mentionRevision = useRef(0);
  const resolving = useRef<number | null>(null);
  const [checking, setChecking] = useState(false);
  const attachedFiles = useMemo(
    () =>
      draftAttachments.filter((entry): entry is PathAttachment => entry.attachment !== undefined),
    [draftAttachments],
  );
  const attachmentPlan = useMemo(
    () => props.planAttachments?.(attachedFiles.map((entry) => entry.attachment)),
    [attachedFiles, props.planAttachments],
  );
  const pastedImages = useMemo(
    () => draftAttachments.flatMap((entry) => entry.image ?? []),
    [draftAttachments],
  );
  const [imageNotice, setImageNotice] = useState<string | null>(null);
  const [copyRequest, setCopyRequest] = useState<{
    path: string;
    decide: (approved: boolean) => void;
  } | null>(null);
  const pending = useRef(0);
  const [loading, setLoading] = useState(false);
  const copyPath = copyRequest?.path;
  const attachmentNotice =
    copyPath !== undefined
      ? "Ctrl+Y 复制 / Ctrl+N 跳过 · " +
        displayText(`${copyPath.split(/[\\/]/u).at(-1) || copyPath} · ${copyPath}`).replace(
          /[\r\n]/gu,
          " ",
        )
      : checking
        ? "正在准备附件，编辑可取消发送"
        : loading
          ? "正在读取剪贴板，请稍后发送"
          : imageNotice;

  async function loadAttachments(work: () => Promise<void>): Promise<void> {
    cancelResolution();
    const version = attachmentDraftVersion.current;
    pending.current += 1;
    setLoading(true);
    try {
      await work();
    } catch {
      if (version === attachmentDraftVersion.current) setImageNotice("附件读取失败，请重新添加");
    } finally {
      if (version === attachmentDraftVersion.current && --pending.current === 0) setLoading(false);
    }
  }

  function resetPendingAttachments(): void {
    attachmentDraftVersion.current += 1;
    pending.current = 0;
    setLoading(false);
    cancelResolution();
  }
  const draft = editor.value;
  const [scroll, setScroll] = useState<number | null>(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const [dismissedCommands, setDismissedCommands] = useState(false);
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<string>>(new Set());
  const [selectedTool, setSelectedTool] = useState<string | null>(null);
  const viewport = useViewport(props.viewport);
  const width = Math.max(1, viewport.columns - 4);
  const lobby =
    approvalKey === null &&
    view.runStatus === "idle" &&
    view.transcript.length === 0 &&
    view.todo === null;
  const lobbyWidth = Math.max(1, Math.min(84, Math.max(50, Math.floor((width * 2) / 3)), width));
  const commands =
    !dismissedCommands &&
    view.pendingApproval === null &&
    view.pendingDisclosure == null &&
    view.pendingQuestion === null &&
    draft.startsWith("/")
      ? COMPOSER_COMMANDS.filter((command) => command.name.startsWith(draft))
      : [];
  const selectedCommand = Math.min(commandIndex, Math.max(0, commands.length - 1));
  // The approval box is taller than the ordinary composer; reserve its lines so
  // the title bar and the decision controls stay on screen together.
  const previewLines = useMemo(() => {
    const preview = view.pendingDisclosure?.safePreview.split("\n") ?? view.pendingApprovalPreview;
    if (preview === null) return wrapText("缺少已记录的操作预览，只能拒绝。", width - 4);
    const details = preview[0] === view.pendingApproval?.toolName ? preview.slice(1) : preview;
    return details.flatMap((line) => wrapText(displayText(line), width - 4));
  }, [view.pendingApprovalPreview, view.pendingDisclosure, view.pendingApproval?.toolName, width]);
  const previewRows = Math.max(1, Math.min(previewLines.length, 9, viewport.rows - 13));
  const inputWidth = Math.max(2, (lobby ? lobbyWidth : width) - (view.queueingInput ? 10 : 9));
  const inputRows = useComposerRows(
    editor,
    inputWidth,
    Math.max(1, Math.min(5, viewport.rows - 9)),
  );
  const bodyRows = Math.max(
    1,
    viewport.rows - (approvalKey === null ? 8 + inputRows.length : 13 + previewRows),
  );
  const lines = documentLines(view, width, expandedTools);
  const maxStart = Math.max(0, lines.length - bodyRows);
  const start = scroll === null ? maxStart : Math.min(scroll, maxStart);
  const capabilities =
    props.capabilities ??
    detectCapabilities({
      noColor: process.env["NO_COLOR"] !== undefined,
      colorterm: process.env["COLORTERM"],
      term: process.env["TERM"],
      force: process.env["LYCWL_COLOR"],
      windowsTerminal: process.env["WT_SESSION"] !== undefined,
    });

  function selectApproval(choice: ApprovalChoice): void {
    if (approvalKey === null) return;
    setApprovalSelection({ key: approvalKey, choice });
  }

  function scrollBy(delta: number): void {
    setScroll((current) => {
      const top = current === null ? maxStart : Math.min(current, maxStart);
      const next = Math.max(0, Math.min(maxStart, top + delta));
      return next === maxStart ? null : next;
    });
  }

  function toggleTool(id: string, reveal = false): void {
    setSelectedTool(id);
    if (reveal && !expandedTools.has(id)) {
      const index = lines.findIndex((line) => line.toolId === id);
      setScroll(index < 0 ? start : index);
    } else {
      setScroll(start);
    }
    setExpandedTools((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function resolveAttachment(requested: string, copy = false) {
    if (props.onAttachPath === undefined) return { attachment: fallbackAttachment(requested) };
    const result = await props.onAttachPath(requested, copy);
    return result.ok ? { attachment: result.attachment } : result;
  }

  function insertInlineBlock(label: string, text: string): void {
    const block: PastedBlock = { label, text };
    setPastedBlocks((current) => [...current, block]);
    setEditor((current) => editText(current, label, {}));
  }

  function insertPastedText(text: string): void {
    if (view.pendingQuestion === null && !/^\/[a-z]+\s/iu.test(draft) && !/^@/u.test(text)) {
      const paths = dragDropPaths(text);
      if (paths !== null) {
        insertPaths(paths);
        return;
      }
    }
    if (!shouldFoldPaste(text)) {
      setEditor((current) => editText(current, text, {}));
      return;
    }
    insertInlineBlock(pasteLabel(text), text);
  }

  function removeInlineBlockAtCursor(backspace: boolean): boolean {
    const parts = characters(editor.value);
    const cursor = Math.min(editor.cursor, parts.length);
    for (const [index, block] of pastedBlocks.entries()) {
      const label = characters(block.label);
      const start = backspace ? cursor - label.length : cursor;
      if (start < 0 || start + label.length > parts.length) continue;
      if (parts.slice(start, start + label.length).join("") !== block.label) continue;
      parts.splice(start, label.length);
      setEditor({ value: parts.join(""), cursor: start });
      setPastedBlocks((current) => current.filter((_, position) => position !== index));
      return true;
    }
    return false;
  }

  function insertPaths(paths: readonly string[]): void {
    if (paths.length === 0) return;
    const value = paths.map(editablePath).join(" ");
    setEditor((current) => {
      const before = characters(current.value)[current.cursor - 1];
      const separator = before && !/\s/u.test(before) ? " " : "";
      return editText(current, `${separator}${value} `, {});
    });
    setImageNotice(null);
  }

  function cancelResolution(): void {
    mentionRevision.current += 1;
    resolving.current = null;
    setChecking(false);
    if (copyRequest !== null) {
      copyRequest.decide(false);
      setCopyRequest(null);
    }
  }

  function discardAttachments(entries: readonly DraftAttachment[]): void {
    const refs = entries.flatMap((entry) => entry.draftRef ?? []);
    if (refs.length > 0)
      void props
        .discardAttachments?.(refs)
        .catch(() => setImageNotice("attachment cleanup failed"));
  }

  async function submit(text: string): Promise<void> {
    const revision = ++mentionRevision.current;
    const expanded = expandPastedBlocks(text, pastedBlocks);
    const trimmed = expanded.trim();
    const detach = /^\/detach(?:\s+(\d+))?$/iu.exec(trimmed);
    if (detach !== null) {
      const index = detach[1] === undefined ? 0 : Number(detach[1]);
      if (index === 0) {
        resetPendingAttachments();
        discardAttachments(draftAttachments);
        setDraftAttachments([]);
        setImageNotice("attachments cleared");
      } else {
        // The composer lists path attachments first. Clipboard-only images follow that list.
        const selected = [
          ...attachedFiles,
          ...draftAttachments.filter((entry) => entry.attachment === undefined),
        ][index - 1];
        if (selected !== undefined) {
          discardAttachments([selected]);
          setDraftAttachments((current) => current.filter((entry) => entry !== selected));
        }
        setImageNotice(
          selected === undefined ? `no attachment ${index}` : `removed attachment ${index}`,
        );
      }
      setEditor({ value: "", cursor: 0 });
      setScroll(null);
      return;
    }
    const localCommand = /^\/[a-z]+(?:\s|$)/iu.test(trimmed) && !/^\/skill(?:\s|$)/iu.test(trimmed);
    const mentions = localCommand ? [] : [...new Set(extractMentionPaths(text))];
    const version = attachmentDraftVersion.current;
    const mentioned: Attachment[] = [];
    const mentionedFolders: string[] = [];
    const copies: DraftAttachment[] = [];
    let sendText = trimmed;
    if (mentions.length > 0) {
      resolving.current = revision;
      setChecking(true);
      let ready = false;
      try {
        for (const requested of mentions) {
          let result = await resolveAttachment(requested);
          if (revision !== mentionRevision.current) return;
          if ("message" in result && result.outside) {
            const approved = await new Promise<boolean>((decide) =>
              setCopyRequest({ path: requested, decide }),
            );
            if (revision !== mentionRevision.current || !approved) return;
            result = await resolveAttachment(requested, true);
            if ("attachment" in result) {
              const draftRef = props.trackAttachment?.(result.attachment);
              if (draftRef !== undefined) copies.push({ draftRef });
            }
            if (revision !== mentionRevision.current) return;
          }
          if ("message" in result) {
            setImageNotice(`${result.message} · ${displayText(requested)}`);
            return;
          }
          const { attachment } = result;
          if (attachment.kind === "folder") mentionedFolders.push(attachment.path);
          else if (
            !attachedFiles.some((entry) => entry.attachment.path === attachment.path) &&
            !mentioned.some((entry) => entry.path === attachment.path)
          )
            mentioned.push(attachment);
        }
        ready = true;
      } catch {
        if (revision === mentionRevision.current) setImageNotice("附件读取失败，请重新添加");
        return;
      } finally {
        if (!ready) discardAttachments(copies);
        if (resolving.current === revision) {
          resolving.current = null;
          setChecking(false);
        }
      }
      sendText = [
        expandPastedBlocks(removeMentionPaths(text), pastedBlocks),
        ...mentionedFolders.map(quoteShellPath),
      ]
        .filter(Boolean)
        .join(" ");
    }
    const images = localCommand ? [] : pastedImages;
    const files = localCommand
      ? []
      : [...attachedFiles.map((draftFile) => draftFile.attachment), ...mentioned];
    const block = renderAttachmentBlock(files);
    const submitted =
      block === null ? sendText : sendText.length === 0 ? block : `${sendText}\n\n${block}`;
    setEditor({ value: "", cursor: 0 });
    const submittedVersion = localCommand ? version : ++attachmentDraftVersion.current;
    if (!localCommand) setDraftAttachments([]);
    setImageNotice(null);
    setScroll(null);
    const accepted = await Promise.resolve()
      .then(() =>
        props.onSubmit(
          submitted,
          images.length === 0 ? undefined : images,
          files.length === 0 ? undefined : files.map((attachment) => attachment.path),
          files.length === 0 ? undefined : files,
        ),
      )
      .catch(() => false);
    if (accepted === false) {
      discardAttachments(copies);
      setEditor((current) =>
        current.value === "" ? { value: text, cursor: characters(text).length } : current,
      );
      if (!localCommand && submittedVersion === attachmentDraftVersion.current) {
        setDraftAttachments((current) => [...draftAttachments, ...current]);
      } else if (!localCommand) {
        discardAttachments(draftAttachments);
      }
    } else {
      setPastedBlocks([]);
    }
  }

  useInput((input, key) => {
    if (view.localPanel != null) return;
    if (key.ctrl && input === "c") {
      // Busy: stop the Run. Idle: this is the explicit exit shortcut.
      if (view.runStatus === "active" || view.runStatus === "waiting") props.onCancelRun();
      else props.onQuit();
      return;
    }
    if (approvalKey !== null) {
      // The composer is an approval box while a decision is pending, so every
      // letter is a decision shortcut rather than text. Scrolling keys still
      // reach the preview; everything else is swallowed.
      if (key.leftArrow) {
        selectApproval(canApprove ? "approve" : "deny");
        return;
      }
      if (key.rightArrow) {
        selectApproval("deny");
        return;
      }
      if (input === "a") {
        if (canApprove) selectApproval("approve");
        return;
      }
      if (input === "d" || key.escape) {
        selectApproval("deny");
        return;
      }
      if (key.return) {
        if (approvalChoice === "approve" && canApprove) props.onApprove();
        else props.onDeny();
        return;
      }
      if (key.upArrow || key.downArrow) scrollBy(key.upArrow ? -1 : 1);
      return;
    }
    if (copyRequest !== null && key.ctrl && (input === "y" || input === "n")) {
      setCopyRequest(null);
      if (input === "n") {
        const value = removeMentionPaths(draft, copyRequest.path);
        setEditor({ value, cursor: characters(value).length });
        setImageNotice("已跳过复制");
      }
      copyRequest.decide(input === "y");
      return;
    }
    if (key.ctrl && input === "v") {
      // A terminal delivers the key, not the image. Reading the clipboard here is
      // the only way to see a pasted picture.
      const read = props.onPasteImage;
      if (read === undefined) return;
      const version = attachmentDraftVersion.current;
      void loadAttachments(async () => {
        const result = await read();
        if (result.kind === "image") {
          const draftRef =
            result.attachment === undefined
              ? undefined
              : props.trackAttachment?.(result.attachment);
          const entry = { ...result, ...(draftRef === undefined ? {} : { draftRef }) };
          if (version !== attachmentDraftVersion.current) {
            discardAttachments([entry]);
            return;
          }
          setDraftAttachments((current) => [...current, entry]);
          setImageNotice(null);
          return;
        }
        if (version !== attachmentDraftVersion.current) return;
        if (result.kind === "files") {
          insertPaths(result.paths);
          return;
        }
        if (result.kind === "text") {
          insertPastedText(result.text);
          return;
        }
        if (result.kind === "too_large") {
          setImageNotice("pasted image is too large");
          return;
        }
        if (result.kind === "unavailable") {
          setImageNotice("could not read the clipboard");
        }
        // "empty" means the clipboard held text; the terminal's own paste already
        // handled it, so nothing is reported.
      });
      return;
    }
    if (key.ctrl && input === "t") {
      const visibleTools = lines
        .slice(start, start + bodyRows)
        .filter((line) => line.toolId !== undefined);
      const id =
        selectedTool !== null &&
        view.transcript.some((entry) => entry.id === selectedTool && entry.tool !== undefined)
          ? selectedTool
          : visibleTools.at(-1)?.toolId;
      if (id !== undefined && id !== null) toggleTool(id, true);
      return;
    }
    if (key.escape) {
      if (commands.length > 0) {
        setDismissedCommands(true);
        return;
      }
      // Escape interrupts; it is not the exit key. Quitting while idle is
      // Ctrl+C, and /quit always works.
      if (view.runStatus === "active" || view.runStatus === "waiting") props.onCancelRun();
      return;
    }
    if (key.pageUp) {
      scrollBy(-Math.max(1, bodyRows - 1));
      return;
    }
    if (key.pageDown) {
      scrollBy(Math.max(1, bodyRows - 1));
      return;
    }
    if (key.ctrl && key.home) {
      setScroll(0);
      return;
    }
    if (key.ctrl && key.end) {
      setScroll(null);
      return;
    }
    if (key.return && resolving.current !== null) return;
    if (key.ctrl && input === "u") {
      resetPendingAttachments();
      setPastedBlocks([]);
      setImageNotice(null);
    } else if (!key.return && resolving.current !== null) cancelResolution();
    if (commands.length > 0) {
      if (key.upArrow || key.downArrow) {
        setCommandIndex(
          (selectedCommand + (key.upArrow ? -1 : 1) + commands.length) % commands.length,
        );
        return;
      }
      const command = commands[selectedCommand];
      if (key.tab && command !== undefined) {
        setEditor({ value: command.name, cursor: command.name.length });
        return;
      }
      if (key.return && command !== undefined && !commandEnabled(view, command)) return;
      if (key.return && command !== undefined) {
        void submit(command.name);
        return;
      }
    }
    if (key.return) {
      const text = draft.trim();
      if (
        view.pendingQuestion === null &&
        (pending.current > 0 || loading || copyPath !== undefined) &&
        !/^\/(?:detach|quit|cancel)(?:\s|$)/iu.test(text)
      )
        return;
      setScroll(null);
      if (view.pendingQuestion !== null || (text.length === 0 && draftAttachments.length === 0))
        setEditor({ value: "", cursor: 0 });
      if (text.length === 0 && draftAttachments.length === 0) return;
      if (view.pendingQuestion !== null) props.onAnswer(text);
      else void submit(text);
      return;
    }
    if ((key.backspace || key.delete) && removeInlineBlockAtCursor(key.backspace === true)) {
      setCommandIndex(0);
      setDismissedCommands(false);
      return;
    }
    setCommandIndex(0);
    setDismissedCommands(false);
    setEditor((current) => editText(current, input, key));
  });

  usePaste((text) => {
    if (view.localPanel != null || approvalKey !== null) return;
    cancelResolution();
    setCommandIndex(0);
    setDismissedCommands(false);
    insertPastedText(text);
  });

  useTerminalWheel(
    (event) => {
      if (view.localPanel != null) return;
      if (
        !lobby &&
        event.row >= 3 &&
        event.row < 3 + bodyRows &&
        event.column <= viewport.columns
      ) {
        scrollBy(event.direction === "up" ? -3 : 3);
      }
    },
    (event) => {
      if (view.localPanel != null || lobby || event.column < 3 || event.column > width + 2) return;
      const offset = event.row - 3;
      if (offset < 0 || offset >= bodyRows) return;
      const id = lines[start + offset]?.toolId;
      if (id !== undefined) toggleTool(id);
    },
  );

  if (view.localPanel === "credential")
    return h(CredentialScreen, {
      width,
      onSave: props.onCorrectCredential ?? (async () => false),
      onClose: () => props.onClosePanel?.(),
    });
  if (view.localPanel === "init" && view.initPreview != null)
    return h(InitPanel, {
      viewport,
      capabilities,
      preview: view.initPreview,
      busy: props.initBusy === true,
      notice: view.commandNotice ?? null,
      onConfirm: () => props.onInitConfirm?.(),
      onCancel: () => props.onClosePanel?.(),
    });
  if (view.localPanel === "sessions")
    return h(SessionList, {
      viewport,
      capabilities,
      sessions: view.sessionList ?? null,
      error: view.sessionListError ?? null,
      busy: view.sessionListBusy === true,
      notice: view.commandNotice ?? null,
      onResume: (sessionId) => props.onSessionResume?.(sessionId),
      onRename: (sessionId, title) => props.onSessionRename?.(sessionId, title),
      onDelete: (sessionId) => props.onSessionDelete?.(sessionId),
      onClose: () => props.onClosePanel?.(),
    });
  if (view.localPanel === "memory")
    return h(MemoryPanel, {
      viewport,
      capabilities,
      entries: view.memoryEntries ?? null,
      error: view.memoryError ?? null,
      busy: view.memoryBusy === true,
      onDelete: (id) => props.onDeleteMemory?.(id),
      onClose: () => props.onClosePanel?.(),
    });
  if (view.localPanel === "mcp")
    return h(McpPanel, {
      viewport,
      capabilities,
      servers: view.mcpServers ?? null,
      error: view.mcpError ?? null,
      busy: view.mcpBusy === true,
      notice: view.commandNotice ?? null,
      onAdd: (entry) => props.onMcpAdd?.(entry),
      onRemove: (serverId) => props.onMcpRemove?.(serverId),
      onClose: () => props.onClosePanel?.(),
    });
  // "init" is rendered above by its own panel; the rest fall through to LocalPanel.
  if (view.localPanel != null && view.localPanel !== "init")
    return h(LocalPanel, {
      key: view.localPanel,
      kind: view.localPanel,
      sessionId: props.sessionId,
      ...(view.skillCatalog === undefined ? {} : { skillCatalog: view.skillCatalog }),
      ...(view.skillCatalogError === undefined
        ? {}
        : { skillCatalogError: view.skillCatalogError }),
      notice: view.commandNotice,
      viewport,
      capabilities,
      onSubmit: props.onSubmit,
      onClose: () => props.onClosePanel?.(),
    });

  if (lobby) {
    return h(
      Box,
      {
        width: viewport.columns,
        height: Math.max(1, viewport.rows - 1),
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      },
      h(Brand, {
        capabilities,
        width: lobbyWidth,
        compact: viewport.rows < 20,
        animated: props.animated,
      }),
      h(
        Box,
        { width: lobbyWidth, flexDirection: "column", marginTop: 1 },
        h(Composer, {
          view,
          inputRows,
          inputWidth,
          capabilities,
          width: lobbyWidth,
          commands,
          selectedCommand,
          commandRows: Math.max(1, Math.min(6, Math.floor((viewport.rows - 5) / 2))),
          attachedImages: pastedImages.length,
          attachedFiles: attachedFiles.length,
          attachmentSummary: summarizeAttachments(attachedFiles, attachmentPlan),
          imageNotice: attachmentNotice,
          animated: props.animated,
        }),
        h(Footer, {
          view,
          capabilities,
          modelLabel: props.modelLabel,
          modeLabel: props.modeLabel,
          width: lobbyWidth,
        }),
      ),
      viewport.rows < 16
        ? null
        : h(
            Box,
            { marginTop: 1 },
            h(Text, colorProps(colorFor("dim", capabilities)), "lycwl  ·  0.1.0"),
          ),
    );
  }
  return h(
    Box,
    {
      flexDirection: "column",
      width: viewport.columns,
      height: Math.max(1, viewport.rows - 1),
      paddingX: 2,
      overflow: "hidden",
    },
    h(TitleBar, { view, capabilities }),
    h(Text, colorProps(colorFor("faint", capabilities)), "─".repeat(width)),
    h(
      Box,
      { flexDirection: "column", height: bodyRows, flexShrink: 0 },
      ...lines.slice(start, start + bodyRows).map((line, index) =>
        h(
          Text,
          {
            key: `${start + index}`,
            ...(line.role === "body" ? {} : colorProps(colorFor(line.role, capabilities))),
            ...(line.bold ? { bold: true } : {}),
            ...(line.background === true && capabilities.depth !== "mono"
              ? { backgroundColor: "black" }
              : {}),
          },
          line.text || " ",
        ),
      ),
    ),
    h(
      Text,
      colorProps(colorFor("faint", capabilities)),
      lines.length > bodyRows
        ? clipText(
            `${start + 1}–${Math.min(start + bodyRows, lines.length)} / ${lines.length}  ·  ${approvalKey === null ? "Scroll / PgUp / PgDn" : "↑↓ 对话"}`,
            width,
          )
        : "─".repeat(width),
    ),
    approvalKey !== null
      ? h(ApprovalBox, {
          key: approvalKey,
          view,
          capabilities,
          width,
          choice: approvalChoice,
          canApprove,
          previewRows,
          previewLines,
        })
      : h(Composer, {
          view,
          inputRows,
          inputWidth,
          capabilities,
          width,
          commands,
          selectedCommand,
          commandRows: Math.max(1, Math.min(6, viewport.rows - 6)),
          attachedImages: pastedImages.length,
          attachedFiles: attachedFiles.length,
          attachmentSummary: summarizeAttachments(attachedFiles, attachmentPlan),
          imageNotice: attachmentNotice,
          animated: props.animated,
        }),
    h(Footer, {
      view,
      capabilities,
      modelLabel: props.modelLabel,
      modeLabel: props.modeLabel,
      width,
    }),
  );
}

type DocumentLine = Readonly<{
  text: string;
  role: "body" | "primary" | "secondary" | "tertiary" | "success" | "dim" | "faint";
  bold?: boolean;
  toolId?: string;
  /** Fill the terminal background to make a tool box read as one block. */
  background?: boolean;
}>;

/** Wrap rather than truncate: approval commands and diffs remain available by paging. */
function documentLines(
  view: TuiViewState,
  width: number,
  expanded: ReadonlySet<string>,
): DocumentLine[] {
  const lines: DocumentLine[] = [];
  function append(text: string, role: DocumentLine["role"], bold = false): void {
    lines.push(...wrapText(displayText(text), width).map((line) => ({ text: line, role, bold })));
  }
  function appendBoxTop(text: string, role: DocumentLine["role"], toolId: string): void {
    if (width < 8) {
      append(text, role, true);
      return;
    }
    const left = "┌─ ";
    const right = " ┐";
    const inner = Math.max(1, width - cellWidth(left) - cellWidth(right));
    const clipped = clipText(displayText(text), Math.max(1, inner - 1));
    const fill = "─".repeat(Math.max(0, inner - cellWidth(clipped) - 1));
    lines.push({
      text: clipText(`${left}${clipped} ${fill}${right}`, width),
      role,
      bold: true,
      toolId,
    });
  }
  function appendBoxBottom(toolId: string): void {
    if (width < 8) return;
    lines.push({
      text: `└${"─".repeat(Math.max(0, width - 2))}┘`,
      role: "faint",
      toolId,
    });
  }
  function appendBoxLine(
    text: string,
    role: DocumentLine["role"],
    toolId: string,
    background = true,
  ): void {
    if (width < 8) {
      append(text, role);
      return;
    }
    const inner = Math.max(1, width - 4);
    const clipped = clipText(displayText(text), inner);
    const padding = " ".repeat(Math.max(0, inner - cellWidth(clipped)));
    lines.push({
      text: `│ ${clipped}${padding} │`,
      role,
      toolId,
      ...(background ? { background: true } : {}),
    });
  }
  function appendToolBlock(entry: TuiViewState["transcript"][number], isExpanded: boolean): void {
    if (entry.tool === undefined) {
      const role = entry.status === "failed" || entry.status === "denied" ? "tertiary" : "dim";
      append(`▌ tool·${entry.status ?? "requested"}`, role, true);
      append(entry.text, "dim");
      return;
    }
    const status = entry.status ?? "requested";
    const role =
      status === "failed" || status === "denied" || status === "outcome_unknown"
        ? "tertiary"
        : status === "succeeded"
          ? "success"
          : "secondary";
    appendBoxTop(`${isExpanded ? "▾" : "▸"} ${entry.tool.summary} · ${status}`, role, entry.id);
    const detailLines =
      entry.tool.details.length === 0 ? ["(no recorded details)"] : entry.tool.details.split("\n");
    const shown = isExpanded ? detailLines : detailLines.slice(0, 2);
    const hidden = detailLines.length - shown.length;
    if (!isExpanded && hidden > 0) {
      appendBoxLine(`… ${hidden} more line(s) · click to expand`, "faint", entry.id);
    }
    for (const detail of shown) {
      for (const wrapped of wrapText(displayText(detail), Math.max(1, width - 4))) {
        appendBoxLine(wrapped, "dim", entry.id);
      }
    }
    appendBoxBottom(entry.id);
  }
  for (const entry of view.transcript) {
    if (entry.kind === "tool") {
      appendToolBlock(entry, expanded.has(entry.id));
      append("", "faint");
      continue;
    }
    if (entry.kind === "system") {
      const failed = entry.status === "failed" || entry.status === "denied";
      append(`[系统${failed ? " · 错误" : ""}] ${entry.text}`, failed ? "tertiary" : "dim");
    } else if (entry.kind === "user") {
      append(`› 你${entry.status === null ? "" : ` · ${entry.status}`}`, "primary", true);
      if (entry.text.length > 0) {
        for (const text of wrapText(displayText(entry.text), width - 2)) {
          lines.push({ text: `  ${text}`, role: "primary" });
        }
      }
      for (const attachment of entry.attachments ?? []) {
        append(`  · ${attachment.name} (${attachment.mediaType}, ${attachment.bytes} B)`, "dim");
      }
    } else {
      append(`▌ Agent${entry.status === "streaming" ? " · 回复中" : ""}`, "body", true);
      append(entry.status === "streaming" ? `${entry.text}▍` : entry.text, "body");
    }
    append("", "faint");
  }
  if (view.todo !== null) {
    append("plan", "secondary", true);
    for (const item of view.todo.items)
      append(
        `${marker(item.state)} ${item.content}`,
        item.state === "completed" ? "success" : "dim",
      );
  }
  if (view.pendingQuestion !== null) {
    const question = view.pendingQuestion;
    append(`▌ question · ${question.question}`, "secondary", true);
    for (const option of question.options) append(`${option.id}) ${option.label}`, "dim");
    append(
      question.answerType === "confirmation"
        ? 'type "yes" or "no"'
        : question.answerType === "text"
          ? "type an answer"
          : question.multiple
            ? "type ids or labels, comma separated"
            : "type an option id or label",
      "faint",
    );
    if (view.answerError !== null) append(`not accepted: ${view.answerError}`, "tertiary");
  }
  return lines;
}

function displayText(text: string): string {
  return text.replace(/[\p{Control}\p{Bidi_Control}]/gu, (character) =>
    character === "\n" || character === "\r"
      ? character
      : character === "\t"
        ? "    "
        : `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );
}

/** One-line title with the run state on the right, as the reference does. */
function TitleBar(props: { view: TuiViewState; capabilities: Capabilities }): ReactElement {
  const { view, capabilities } = props;
  const state = view.waitingKind === null ? view.runStatus : `waiting:${view.waitingKind}`;
  const stateColor =
    view.runStatus === "failed"
      ? colorFor("tertiary", capabilities)
      : view.waitingKind !== null
        ? colorFor("secondary", capabilities)
        : view.runStatus === "completed"
          ? colorFor("success", capabilities)
          : colorFor("dim", capabilities);
  return h(
    Box,
    { justifyContent: "space-between" },
    h(Text, { bold: true, ...colorProps(colorFor("primary", capabilities)) }, "lycwl"),
    h(Text, colorProps(stateColor), state),
  );
}

function marker(state: string): string {
  if (state === "completed") return "[x]";
  if (state === "in_progress") return "[>]";
  if (state === "cancelled") return "[-]";
  return "[ ]";
}

/**
 * High-consequence operations start on Cancel.
 *
 * The preview's structured `risk=` lines are the source, not the command text.
 * Ordinary shell commands keep the previous one-Enter approve path.
 */
function highRiskApproval(
  toolName: string | undefined,
  preview: readonly string[] | null,
): boolean {
  if (toolName === "delete_path") return true;
  if (toolName !== "shell" || preview === null) return false;
  return preview.some(
    (line) =>
      line.startsWith("risk=destruction:") ||
      line.startsWith("risk=history_rewrite:") ||
      line.startsWith("risk=privilege_change:") ||
      (line.startsWith("risk=deletion:") && line.includes("without prompting")),
  );
}

/**
 * The approval box that replaces the composer while a decision is pending.
 *
 * Keep the recorded preview pageable independently of the decision controls.
 */
function ApprovalBox(props: {
  view: TuiViewState;
  capabilities: Capabilities;
  width: number;
  choice: ApprovalChoice;
  canApprove: boolean;
  previewRows: number;
  previewLines: readonly string[];
}): ReactElement {
  const { view, capabilities, choice, canApprove, previewRows, previewLines } = props;
  const [offset, setOffset] = useState(0);
  const last = Math.max(0, previewLines.length - previewRows);
  const start = Math.min(offset, last);
  useInput((_input, key) => {
    if (key.pageDown) setOffset(Math.min(last, start + previewRows));
    if (key.pageUp) setOffset(Math.max(0, start - previewRows));
    if (key.ctrl && key.home) setOffset(0);
    if (key.ctrl && key.end) setOffset(last);
  });
  const disclosure = view.pendingDisclosure !== null;
  const name = view.pendingApproval?.toolName ?? "";
  const title = disclosure ? "确认再次发送敏感内容" : `工具审批 · ${name}`;
  const purpose = disclosure
    ? "向预览中的目标发送敏感上下文"
    : view.pendingVerificationCommand
      ? "Agent 请求运行项目验证"
      : (APPROVAL_PURPOSES[name] ??
        (name.startsWith("mcp__") ? "调用外部 MCP 工具" : "执行下方预览的操作"));
  const approveLabel = disclosure ? "同意发送" : "同意本次执行";
  const cancelText = `${choice === "deny" ? "▶ " : "  "}拒绝`;
  const innerWidth = Math.max(1, props.width - 4);
  return h(
    Box,
    {
      flexDirection: "column",
      flexShrink: 0,
      width: props.width,
      borderStyle: "round",
      borderColor: colorFor("secondary", capabilities),
      paddingX: 1,
    },
    h(
      Text,
      { bold: true, ...colorProps(colorFor("secondary", capabilities)) },
      clipText(displayText(title), innerWidth),
    ),
    h(Text, null, clipText(`用途  ${purpose}`, innerWidth)),
    ...previewLines
      .slice(start, start + previewRows)
      .map((line, index) => h(Text, { key: start + index }, line || " ")),
    h(
      Box,
      null,
      canApprove &&
        h(
          Text,
          {
            ...colorProps(
              colorFor(choice === "approve" && canApprove ? "secondary" : "dim", capabilities),
            ),
            ...(choice === "approve" && canApprove ? { bold: true } : {}),
          },
          `${choice === "approve" ? "▶ " : "  "}${approveLabel}`,
        ),
      h(Text, null, "    "),
      h(
        Text,
        {
          ...colorProps(colorFor(choice === "deny" ? "secondary" : "dim", capabilities)),
          ...(choice === "deny" ? { bold: true } : {}),
        },
        cancelText,
      ),
    ),
    h(
      Text,
      colorProps(colorFor("faint", capabilities)),
      clipText(
        last > 0
          ? `Enter 确认 · ←/→ · PgUp/PgDn ${start + 1}–${start + previewRows}/${previewLines.length}`
          : "←/→ 选择 · Enter 确认",
        innerWidth,
      ),
    ),
  );
}

/**
 * The composer, with the lane bar on its left edge.
 *
 * The bar is the reference's most recognisable element: it marks where input goes and
 * carries the accent colour, so the input area is identifiable without a label.
 */
function Composer(props: {
  view: TuiViewState;
  inputRows: ReturnType<typeof useComposerRows>;
  inputWidth: number;
  capabilities: Capabilities;
  width: number;
  commands: (typeof COMPOSER_COMMANDS)[number][];
  selectedCommand: number;
  commandRows: number;
  /** Images attached to the draft but not yet sent. */
  attachedImages: number;
  /** Local file paths attached to the draft but not yet sent. */
  attachedFiles: number;
  /** Name and delivery mode for each attached file, when known. */
  attachmentSummary: string | null;
  /** Why the last paste produced no image. */
  imageNotice: string | null;
  animated?: boolean | undefined;
}): ReactElement {
  const { view, capabilities } = props;
  const accent = colorFor(view.queueingInput ? "secondary" : "primary", capabilities);
  const hint =
    view.pendingQuestion !== null
      ? "Enter answer"
      : view.queueingInput
        ? "queued as supplementary input · Esc cancels the run"
        : view.canSubmit
          ? "Enter submits · / commands · Ctrl+C exits"
          : "run is busy · Esc cancels";
  const attachmentLabel = [
    props.attachedImages === 0 ? null : `[image ×${props.attachedImages}]`,
    props.attachedFiles === 0 ? null : props.attachmentSummary,
  ]
    .filter(Boolean)
    .join(" ");
  return h(
    Box,
    { flexDirection: "column", marginTop: 1, flexShrink: 0 },
    attachmentLabel.length === 0
      ? null
      : h(
          Text,
          { ...colorProps(colorFor("secondary", capabilities)), wrap: "truncate-end" },
          attachmentLabel,
        ),
    h(
      Box,
      null,
      h(Text, colorProps(accent), "▌ "),
      h(Text, colorProps(accent), view.queueingInput ? "queue" : "task"),
      h(Text, null, " › "),
      h(
        Box,
        { flexDirection: "column", width: props.inputWidth },
        ...props.inputRows.map(({ value, cursor }, index) =>
          cursor === null
            ? h(Text, { key: index, ...colorProps(accent) }, value)
            : h(TextInput, {
                key: "cursor",
                value,
                cursor,
                width: props.inputWidth,
                color: accent,
              }),
        ),
      ),
    ),
    h(
      Box,
      { marginLeft: 2 },
      view.activity === null || props.imageNotice !== null
        ? h(
            Text,
            colorProps(colorFor("faint", capabilities)),
            clipText(props.imageNotice ?? view.commandNotice ?? hint, Math.max(1, props.width - 2)),
          )
        : h(ActivityIndicator, {
            activity: view.activity,
            capabilities,
            width: Math.max(1, props.width - 2),
            animated: props.animated,
          }),
    ),
    h(CommandMenu, {
      commands: props.commands,
      selected: props.selectedCommand,
      enabled: view.canSubmit,
      width: props.width,
      capabilities,
      rows: props.commandRows,
    }),
  );
}

/**
 * Footer: mode on the left, model, tokens and status on the right.
 *
 * Clip each segment independently so they cannot collide on narrow terminals.
 */
function Footer(props: {
  view: TuiViewState;
  capabilities: Capabilities;
  modelLabel: string | undefined;
  modeLabel: string | undefined;
  width: number;
}): ReactElement {
  const { view, capabilities, modelLabel } = props;
  const approvalPending = view.pendingApproval !== null || view.pendingDisclosure != null;
  const mode = approvalPending
    ? "approval"
    : view.queueingInput
      ? "queue"
      : view.runStatus === "idle"
        ? "ready"
        : view.runStatus;
  const accent = colorFor(view.runStatus === "failed" ? "tertiary" : "primary", capabilities);
  return h(
    Box,
    { marginTop: 1, justifyContent: "space-between" },
    h(
      Text,
      { bold: true, ...colorProps(accent) },
      clipText(
        props.modeLabel === undefined ? mode : `${props.modeLabel} · ${mode}`,
        Math.max(1, Math.floor(props.width / 2)),
      ),
    ),
    h(
      Text,
      colorProps(colorFor("dim", capabilities)),
      clipText(
        [modelLabel ?? null, tokenSegment(view.usage), view.safeCode]
          .filter((part): part is string => part !== null && part !== undefined && part !== "")
          .join(" · "),
        Math.max(1, Math.floor(props.width / 2) - 1),
      ),
    ),
  );
}

/**
 * Context occupancy.
 *
 * Shown before the token total because it is the figure that changes during a Run:
 * the total only exists once the Run ends. A window that is unknown shows the raw
 * count instead of a percentage, because a percentage without a denominator would
 * be invented.
 */
function meterSegment(meter: TuiViewState["meter"]): string | null {
  if (meter === null || meter.used === 0) return null;
  if (meter.window === null || meter.fraction === null) return `ctx ${compact(meter.used)}`;
  const percent = Math.floor(meter.fraction * 100);
  return `ctx ${percent}%${meter.atCompaction ? " !" : ""}`;
}

/**
 * Token counts for the last finished Run.
 *
 * Absent means the provider reported nothing, which is shown as nothing rather
 * than as a zero count. `cached` is a subset of the input count, shown because it
 * explains a large prompt with a small effective cost.
 */
function tokenSegment(usage: TuiViewState["usage"]): string | null {
  if (usage === null || usage === undefined) return null;
  const total = usage.inputTokens + usage.outputTokens;
  if (total === 0) return null;
  const cached =
    usage.cachedInputTokens === undefined ? "" : ` (${compact(usage.cachedInputTokens)} cached)`;
  return `${compact(total)} tok${cached}`;
}

/** Thousands as `1.2k`, so a footer segment stays short. */
function compact(value: number): string {
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/u, "")}k`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M`;
}
