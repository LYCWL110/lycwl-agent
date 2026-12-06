import { Box, Text, useInput } from "ink";
import { createElement, type ReactElement, useState } from "react";
import {
  type ContextWindowSource,
  DEFAULT_CONTEXT_WINDOW,
} from "../domain/config/model-context.ts";

import {
  INPUT_OVERRIDES,
  maskSecret,
  type ProviderInputOverride,
  protocolReasoningEfforts,
  type ReasoningEffort,
  SUPPORTED_PROTOCOLS,
  type SupportedProtocol,
} from "../domain/config/provider-config.ts";
import { ConfigChrome, clipText, colorProps, useViewport, type Viewport } from "./chrome.ts";
import { type Capabilities, colorFor, detectCapabilities, rowStyle } from "./palette.ts";
import { characters, editText } from "./text-edit.ts";
import { TextInput } from "./text-input.ts";

/**
 * First-time setup screen (S02 "初次设置").
 *
 * Rules this screen follows:
 * - the key input never echoes, and the stored key is never displayed;
 * - save and discard are separate, explicit actions;
 * - a validation error is shown against the field, and the draft is kept;
 * - this screen performs no I/O. It reports a draft upward; the caller decides
 *   whether to write it.
 */

const h = createElement;

export type SetupField =
  | "protocol"
  | "baseUrl"
  | "model"
  | "reasoningEffort"
  | "imageInput"
  | "pdfInput"
  | "apiKey"
  | "contextWindow"
  | "maxOutputTokens"
  | "credentialRef";

export type SetupDraft = Readonly<{
  protocol?: SupportedProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  credentialRef: string;
  reasoningEffort?: ReasoningEffort;
  imageInput?: ProviderInputOverride;
  pdfInput?: ProviderInputOverride;
  contextWindow?: string | number | null;
  contextWindowSource?: ContextWindowSource;
  maxOutputTokens?: string | number | null;
}>;

export type SetupProps = Readonly<{
  initial: Partial<SetupDraft>;
  /** True when a credential already exists; the key field is then optional. */
  hasStoredCredential: boolean;
  /** Last validation failure, if any. */
  error: Readonly<{ field: SetupField; code: string }> | null;
  /** Non-fatal warnings, e.g. plaintext storage. */
  warnings: readonly string[];
  capabilities?: Capabilities;
  viewport?: Viewport;
  busy?: boolean;
  saveError?: string | null;
  animated?: boolean;
  onBrowse?: (draft: SetupDraft, column?: "model" | "reasoning") => void;
  onSave: (draft: SetupDraft) => void;
  onDiscard: () => void;
}>;

const FIELD_ORDER: readonly SetupField[] = [
  "baseUrl",
  "protocol",
  "apiKey",
  "model",
  "reasoningEffort",
  "imageInput",
  "pdfInput",
  "contextWindow",
  "maxOutputTokens",
  "credentialRef",
];

const FIELD_LABEL: Readonly<Record<SetupField, string>> = {
  protocol: "Protocol",
  baseUrl: "Base URL",
  model: "Model",
  credentialRef: "Credential reference",
  apiKey: "API key",
  reasoningEffort: "Reasoning",
  imageInput: "Images",
  pdfInput: "PDF input",
  contextWindow: "Context tokens",
  maxOutputTokens: "Output tokens",
};
const PROTOCOL_LABEL: Readonly<Record<SupportedProtocol, string>> = {
  anthropic_messages: "Anthropic",
  openai_chat: "OpenAI Chat",
  openai_responses: "Responses",
};

export function SetupScreen(props: SetupProps): ReactElement {
  const [draft, setDraft] = useState<
    SetupDraft & {
      protocol: SupportedProtocol;
      contextWindow: string;
      maxOutputTokens: string;
    }
  >({
    protocol: props.initial.protocol ?? "anthropic_messages",
    baseUrl: props.initial.baseUrl ?? "https://api.anthropic.com",
    model: props.initial.model ?? "",
    apiKey: props.initial.apiKey ?? "",
    credentialRef: props.initial.credentialRef ?? "provider-main",
    reasoningEffort: props.initial.reasoningEffort ?? "default",
    imageInput: props.initial.imageInput ?? "auto",
    pdfInput: props.initial.pdfInput ?? "auto",
    contextWindow: props.initial.contextWindow == null ? "" : String(props.initial.contextWindow),
    ...(props.initial.contextWindowSource === undefined
      ? {}
      : { contextWindowSource: props.initial.contextWindowSource }),
    maxOutputTokens:
      props.initial.maxOutputTokens === undefined || props.initial.maxOutputTokens === null
        ? ""
        : String(props.initial.maxOutputTokens),
  });
  const actions = [...FIELD_ORDER, ...(props.onBrowse ? ["models"] : []), "save", "discard"];
  const [focus, setFocus] = useState<string>(props.hasStoredCredential ? "baseUrl" : "protocol");
  const [editing, setEditing] = useState(false);
  const [cursors, setCursors] = useState<Record<SetupField, number>>({
    protocol: 0,
    baseUrl: characters(props.initial.baseUrl ?? "https://api.anthropic.com").length,
    model: characters(props.initial.model ?? "").length,
    credentialRef: characters(props.initial.credentialRef ?? "provider-main").length,
    apiKey: characters(props.initial.apiKey ?? "").length,
    reasoningEffort: 0,
    imageInput: 0,
    pdfInput: 0,
    contextWindow: String(props.initial.contextWindow ?? "").length,
    maxOutputTokens:
      props.initial.maxOutputTokens === undefined || props.initial.maxOutputTokens === null
        ? 0
        : String(props.initial.maxOutputTokens).length,
  });
  const viewport = useViewport(props.viewport);
  const width = Math.max(1, Math.min(84, viewport.columns - 4));
  const capabilities =
    props.capabilities ??
    detectCapabilities({
      noColor: process.env["NO_COLOR"] !== undefined,
      colorterm: process.env["COLORTERM"],
      term: process.env["TERM"],
      force: process.env["LYCWL_COLOR"],
      windowsTerminal: process.env["WT_SESSION"] !== undefined,
    });

  function cycleProtocol(delta: number): void {
    setDraft((current) => {
      const index = SUPPORTED_PROTOCOLS.indexOf(current.protocol);
      const next = (index + delta + SUPPORTED_PROTOCOLS.length) % SUPPORTED_PROTOCOLS.length;
      const protocol = SUPPORTED_PROTOCOLS[next] ?? "anthropic_messages";
      return {
        ...current,
        protocol,
        ...(current.contextWindowSource === "default" ||
        current.contextWindowSource === "upstream" ||
        current.contextWindow === ""
          ? {
              contextWindow: String(DEFAULT_CONTEXT_WINDOW),
              contextWindowSource: "default" as const,
            }
          : {}),
      };
    });
  }

  function cycleReasoning(delta: number): void {
    if (props.onBrowse !== undefined) {
      props.onBrowse(draft, "reasoning");
      return;
    }
    setDraft((current) => {
      const efforts = protocolReasoningEfforts(current.protocol);
      const index = efforts.indexOf(current.reasoningEffort ?? "default");
      return {
        ...current,
        reasoningEffort: efforts[(index + delta + efforts.length) % efforts.length] ?? "default",
      };
    });
  }

  function cycleInputOverride(field: "imageInput" | "pdfInput", delta: number): void {
    setDraft((current) => {
      const index = INPUT_OVERRIDES.indexOf(current[field] ?? "auto");
      return {
        ...current,
        [field]:
          INPUT_OVERRIDES[(index + delta + INPUT_OVERRIDES.length) % INPUT_OVERRIDES.length] ??
          "auto",
      };
    });
  }

  useInput((input, key) => {
    if (props.busy) return;
    if (key.escape) {
      if (editing) setEditing(false);
      else props.onDiscard();
      return;
    }
    if (key.ctrl && input === "s") {
      props.onSave(draft);
      return;
    }
    if (key.tab || key.downArrow) {
      setEditing(false);
      setFocus(
        (current) =>
          actions[
            (actions.indexOf(current) + (key.shift ? -1 : 1) + actions.length) % actions.length
          ] ?? "baseUrl",
      );
      return;
    }
    if (key.upArrow) {
      setEditing(false);
      setFocus(
        (current) =>
          actions[(actions.indexOf(current) - 1 + actions.length) % actions.length] ?? "baseUrl",
      );
      return;
    }
    if (key.return) {
      if (focus === "save") props.onSave(draft);
      else if (focus === "discard") props.onDiscard();
      else if (focus === "models") props.onBrowse?.(draft);
      else if (focus === "model" && !editing && props.onBrowse) props.onBrowse(draft);
      else if (focus === "protocol") cycleProtocol(1);
      else if (focus === "reasoningEffort") cycleReasoning(1);
      else if (focus === "imageInput") cycleInputOverride("imageInput", 1);
      else if (focus === "pdfInput") cycleInputOverride("pdfInput", 1);
      else setEditing((current) => !current);
      return;
    }
    if (!editing && !key.ctrl && !key.meta && input === "s") {
      props.onSave(draft);
      return;
    }
    if (focus === "protocol") {
      if (key.leftArrow || key.rightArrow || input === " ") {
        cycleProtocol(key.leftArrow ? -1 : 1);
      }
      return;
    }
    if (focus === "reasoningEffort") {
      if (key.leftArrow || key.rightArrow || input === " ") cycleReasoning(key.leftArrow ? -1 : 1);
      return;
    }
    if (focus === "imageInput" || focus === "pdfInput") {
      if (key.leftArrow || key.rightArrow || input === " ")
        cycleInputOverride(focus, key.leftArrow ? -1 : 1);
      return;
    }
    if (!editing || !FIELD_ORDER.includes(focus as SetupField)) return;
    const field = focus as Exclude<
      SetupField,
      "protocol" | "reasoningEffort" | "imageInput" | "pdfInput"
    >;
    const next = editText({ value: draft[field], cursor: cursors[field] }, input, key);
    setDraft((current) => ({
      ...current,
      [field]: next.value,
      ...(field === "contextWindow" && next.value !== current.contextWindow
        ? { contextWindowSource: next.value === "" ? ("default" as const) : ("manual" as const) }
        : {}),
      ...(field === "apiKey" &&
      next.value !== current.apiKey &&
      current.contextWindowSource === "upstream"
        ? { contextWindow: String(DEFAULT_CONTEXT_WINDOW), contextWindowSource: "default" as const }
        : {}),
      ...((field === "model" || field === "baseUrl") &&
      next.value !== current[field] &&
      (current.contextWindowSource === "default" ||
        current.contextWindowSource === "upstream" ||
        current.contextWindow === "")
        ? { contextWindow: String(DEFAULT_CONTEXT_WINDOW), contextWindowSource: "default" as const }
        : {}),
      ...(field === "model" && next.value !== current.model
        ? { imageInput: "auto" as const, pdfInput: "auto" as const }
        : {}),
    }));
    setCursors((current) => ({ ...current, [field]: next.cursor }));
  });

  return h(
    ConfigChrome,
    { capabilities, viewport, title: "Provider setup", animated: props.animated },
    h(
      Box,
      { flexDirection: "column" },
      ...FIELD_ORDER.map((field) =>
        h(FieldRow, {
          key: field,
          field,
          value:
            field === "reasoningEffort"
              ? `${draft.reasoningEffort ?? "default"}${props.onBrowse ? "" : " (manual)"}`
              : field === "imageInput" || field === "pdfInput"
                ? `${draft[field] ?? "auto"}${draft[field] === undefined || draft[field] === "auto" ? " (catalog)" : ""}`
                : field === "maxOutputTokens" &&
                    draft.maxOutputTokens === "" &&
                    !(editing && focus === field)
                  ? "model max"
                  : draft[field],
          focused: focus === field,
          editing: editing && focus === field,
          cursor: cursors[field],
          stored: field === "apiKey" && props.hasStoredCredential,
          required:
            field !== "reasoningEffort" &&
            field !== "maxOutputTokens" &&
            field !== "imageInput" &&
            field !== "pdfInput" &&
            !(field === "apiKey" && props.hasStoredCredential),
          error: props.error !== null && props.error.field === field ? props.error.code : null,
          capabilities,
          width,
        }),
      ),
      h(Text, colorProps(colorFor("faint", capabilities)), "─".repeat(width)),
      ...actions
        .filter((action) => !FIELD_ORDER.includes(action as SetupField))
        .map((action) =>
          h(
            Text,
            {
              key: action,
              bold: focus === action,
              ...colorProps(colorFor(focus === action ? "secondary" : "dim", capabilities)),
            },
            `${focus === action ? "▸" : " "} ${action === "save" ? "Save" : action === "discard" ? "Discard" : "Models / catalog"}`,
          ),
        ),
      viewport.rows < 26
        ? h(
            Text,
            colorProps(colorFor("dim", capabilities)),
            editing
              ? "Editing · Enter finish · Ctrl+S save"
              : width < 60
                ? "Enter edit · Ctrl+S save"
                : "↑ ↓ Tab · Enter edit · ← → cycle · Ctrl+S save · Esc discards",
          )
        : h(
            Box,
            { flexDirection: "column" },
            h(
              Text,
              colorProps(colorFor("dim", capabilities)),
              editing
                ? "Editing · ← → Home/End · Ctrl+U clear"
                : "↑ ↓ Tab select · Enter edit · ← → protocol",
            ),
            h(
              Text,
              colorProps(colorFor("dim", capabilities)),
              editing
                ? "Enter finish · Ctrl+S save · Esc finish"
                : "s / Ctrl+S save · Esc discards",
            ),
          ),
      ...props.warnings.map((warning, index) =>
        h(
          Box,
          { key: `warn-${index}`, marginTop: index === 0 ? 1 : 0 },
          h(Text, colorProps(colorFor("secondary", capabilities)), `warning: ${warning}`),
        ),
      ),
      props.saveError
        ? h(Text, colorProps(colorFor("tertiary", capabilities)), `Save failed: ${props.saveError}`)
        : null,
      props.busy ? h(Text, colorProps(colorFor("secondary", capabilities)), "Saving…") : null,
    ),
  );
}

function FieldRow(props: {
  field: SetupField;
  value: string;
  focused: boolean;
  editing: boolean;
  cursor: number;
  stored: boolean;
  required: boolean;
  error: string | null;
  capabilities: Capabilities;
  width: number;
}): ReactElement {
  const label =
    props.width < 60 && props.field === "credentialRef" ? "Credential" : FIELD_LABEL[props.field];
  const protocolLabel = PROTOCOL_LABEL[props.value as SupportedProtocol];
  const style = rowStyle({
    role: props.focused ? "primary" : "dim",
    focused: props.focused,
    capabilities: props.capabilities,
  });
  return h(
    Box,
    { flexDirection: "column", width: props.width },
    h(
      Box,
      { width: props.width },
      h(Text, colorProps(style.color), props.focused ? "▸ " : "  "),
      h(
        Box,
        { width: props.width < 60 ? 13 : 24, flexShrink: 0 },
        h(Text, { bold: props.focused }, clipText(label, props.width < 60 ? 10 : 21)),
        props.required ? h(Text, colorProps(colorFor("tertiary", props.capabilities)), " *") : null,
      ),
      props.editing
        ? h(TextInput, {
            value: props.value,
            cursor: props.cursor,
            width: Math.max(1, props.width - (props.width < 60 ? 15 : 26)),
            sensitive: props.field === "apiKey",
            color: style.color,
          })
        : h(
            Text,
            {
              ...colorProps(style.color),
              ...(style.backgroundColor === undefined
                ? {}
                : { backgroundColor: style.backgroundColor }),
              ...(style.inverse ? { inverse: true } : {}),
            },
            clipText(
              props.field === "protocol"
                ? `‹ ${protocolLabel ?? props.value} ›`
                : props.field === "reasoningEffort"
                  ? `‹ ${props.value} ›`
                  : props.field === "apiKey"
                    ? props.value.length > 0
                      ? maskSecret(props.value)
                      : props.stored
                        ? "(stored)"
                        : "(empty)"
                    : props.value.length === 0
                      ? "(empty)"
                      : props.value,
              Math.max(1, props.width - (props.width < 60 ? 15 : 26)),
            ),
          ),
    ),
    props.error === null
      ? null
      : h(Box, { marginLeft: 2 }, h(Text, { color: "red" }, `invalid: ${props.error}`)),
  );
}
