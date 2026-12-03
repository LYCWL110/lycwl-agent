import type { SupportedProtocol } from "../config/provider-config.ts";
import type { Attachment } from "./attachment.ts";
import { type CapabilityCatalog, resolveInputCapability } from "./capabilities.ts";

export type AttachmentDeliveryReason =
  | "supported"
  | "too_large"
  | "unsupported"
  | "unknown"
  | "unconfigured";

/**
 * How one attachment will travel with the next model request.
 *
 * `native` means the adapter embeds the bytes (image blocks or a PDF document
 * block); `path` means only the quoted local path is sent and a tool reads the
 * file later. The two are not interchangeable after a Provider rejects media.
 */
export type AttachmentDelivery = Readonly<{
  mode: "native" | "path";
  reason: AttachmentDeliveryReason;
}>;

export function resolveAttachmentDelivery(input: {
  attachment: Attachment;
  protocol: SupportedProtocol | null;
  model: string | null;
  catalog: CapabilityCatalog;
  nativePdfMaxBytes: number;
}): AttachmentDelivery {
  const { attachment, protocol, model, catalog, nativePdfMaxBytes } = input;
  if (protocol === null || model === null) return { mode: "path", reason: "unconfigured" };
  const capability = resolveInputCapability(protocol, model, attachment.kind, catalog);
  if (capability === "unknown") return { mode: "path", reason: "unknown" };
  if (capability !== "supported") return { mode: "path", reason: "unsupported" };
  if (attachment.kind === "pdf" && attachment.bytes > nativePdfMaxBytes)
    return { mode: "path", reason: "too_large" };
  return { mode: "native", reason: "supported" };
}
