import type { SupportedProtocol } from "../config/provider-config.ts";
import type { AttachmentKind } from "./attachment.ts";

/** Native content the Provider can accept in a model request. */
export type InputModality = "text" | "image" | "pdf" | "audio" | "video";

const PROTOCOL_MODALITIES: Readonly<Record<SupportedProtocol, readonly InputModality[]>> = {
  anthropic_messages: ["text", "image", "pdf"],
  openai_chat: ["text", "image"],
  openai_responses: ["text", "image", "pdf"],
};

/**
 * A small static table for model families whose native input is known.
 *
 * This is deliberately conservative: a model not listed here accepts text only,
 * so an attachment falls back to a local path plus read_file/read_pdf instead of
 * being sent as a content block the endpoint may reject.
 */
function staticModelModalities(model: string): readonly InputModality[] | null {
  const name = model.toLowerCase();
  if (name.startsWith("claude-")) return ["text", "image", "pdf"];
  if (name.includes("deepseek-v4.1-flash")) return ["text", "image"];
  if (name.startsWith("gemini-")) return ["text", "image", "pdf"];
  if (name.startsWith("gpt-4o") || name.startsWith("gpt-4.1")) return ["text", "image"];
  if (name.startsWith("gpt-5") || name.startsWith("o3") || name.startsWith("o4"))
    return ["text", "image", "pdf"];
  return null;
}

export function modelInputModalities(
  protocol: SupportedProtocol,
  model: string,
): readonly InputModality[] {
  const protocolModalities = PROTOCOL_MODALITIES[protocol];
  const declared = staticModelModalities(model);
  if (declared === null) return ["text"];
  return protocolModalities.filter((modality) => declared.includes(modality));
}

export function supportsNativeInput(
  protocol: SupportedProtocol,
  model: string,
  kind: AttachmentKind,
): boolean {
  if (kind === "text" || kind === "binary") return false;
  return modelInputModalities(protocol, model).includes(kind);
}
