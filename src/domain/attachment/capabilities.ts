import type { ProviderInputOverride, SupportedProtocol } from "../config/provider-config.ts";
import type { AttachmentKind } from "./attachment.ts";

/** Native content the Provider can accept in a model request. */
export type InputModality = "text" | "image" | "pdf" | "audio" | "video";

/** Supported, unsupported, or not declared by any capability source. */
export type CapabilityState = "supported" | "unsupported" | "unknown";

/** Exact model-id to declared input modalities, loaded from models.dev. */
export type CapabilityCatalog = ReadonlyMap<string, ReadonlySet<InputModality>>;

export type AttachmentProviderPolicies = ReadonlyMap<
  string,
  Readonly<{ models: CapabilityCatalog; nativePdfMaxBytes?: number }>
>;

export function attachmentProviderKey(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
      return null;
    return url.href.replace(/\/+$/u, "").replace(/\/v1(?:beta)?$/iu, "");
  } catch {
    return null;
  }
}

const PROTOCOL_MODALITIES: Readonly<Record<SupportedProtocol, readonly InputModality[]>> = {
  anthropic_messages: ["text", "image", "pdf"],
  openai_chat: ["text", "image"],
  openai_responses: ["text", "image", "pdf"],
};

/**
 * Resolve one attachment kind without guessing from the model name.
 *
 * The provider protocol is the adapter boundary; the catalog is the model
 * declaration. A missing catalog entry is unknown, not unsupported, so callers
 * can use a path reference and still let the user configure an override later.
 */
export function resolveInputCapability(
  protocol: SupportedProtocol,
  model: string,
  kind: AttachmentKind,
  catalog: CapabilityCatalog,
  providerModels?: CapabilityCatalog,
  override?: ProviderInputOverride,
): CapabilityState {
  if (kind === "text" || kind === "binary" || kind === "folder") return "unsupported";
  if (!PROTOCOL_MODALITIES[protocol].includes(kind)) return "unsupported";
  if (override === "supported") return "supported";
  if (override === "unsupported") return "unsupported";
  const declared = providerModels?.get(model) ?? catalog.get(model);
  if (declared === undefined) return "unknown";
  return declared.has(kind) ? "supported" : "unsupported";
}

export function supportsNativeInput(
  protocol: SupportedProtocol,
  model: string,
  kind: AttachmentKind,
  catalog: CapabilityCatalog = new Map(),
  providerModels?: CapabilityCatalog,
  override?: ProviderInputOverride,
): boolean {
  return (
    resolveInputCapability(protocol, model, kind, catalog, providerModels, override) === "supported"
  );
}
