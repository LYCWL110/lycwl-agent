import type { ProviderInputOverride, SupportedProtocol } from "../config/provider-config.ts";
import { type Attachment, isNativeImageType } from "./attachment.ts";
import {
  type AttachmentProviderPolicies,
  attachmentProviderKey,
  type CapabilityCatalog,
  resolveInputCapability,
} from "./capabilities.ts";
import { NATIVE_IMAGE_MAX_BYTES } from "./limits.ts";

export type AttachmentDeliveryReason =
  | "supported"
  | "too_large"
  | "empty"
  | "image_count"
  | "batch_bytes"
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

export type AttachmentDeliveryPolicy = Omit<
  Parameters<typeof resolveAttachmentDelivery>[0],
  "attachment"
>;

export function createAttachmentDeliveryBudget(policy: AttachmentDeliveryPolicy) {
  let remainingBytes = Math.max(16 * 1024 * 1024, policy.nativePdfMaxBytes);
  let remainingImages = 6;
  return {
    describe(attachment: Attachment): AttachmentDelivery {
      const delivery = resolveAttachmentDelivery({ ...policy, attachment });
      if (delivery.mode === "path") return delivery;
      if (attachment.bytes === 0) return { mode: "path", reason: "empty" };
      if (attachment.kind === "image" && remainingImages === 0)
        return { mode: "path", reason: "image_count" };
      if (attachment.bytes > remainingBytes) return { mode: "path", reason: "batch_bytes" };
      return delivery;
    },
    add(attachment: Attachment, bytes: number): void {
      remainingBytes -= bytes;
      if (attachment.kind === "image") remainingImages -= 1;
    },
  };
}

export function planAttachmentDelivery(
  attachments: readonly Attachment[],
  policy: AttachmentDeliveryPolicy,
): readonly AttachmentDelivery[] {
  const budget = createAttachmentDeliveryBudget(policy);
  return attachments.map((attachment) => {
    const delivery = budget.describe(attachment);
    if (delivery.mode === "native") budget.add(attachment, attachment.bytes);
    return delivery;
  });
}

export function getAttachmentDeliveryPolicy(
  config: Readonly<{
    protocol: SupportedProtocol | null;
    model: string | null;
    baseUrl: string | null;
    imageInput?: ProviderInputOverride | null;
    pdfInput?: ProviderInputOverride | null;
  }> | null,
  catalog: CapabilityCatalog,
  nativePdfMaxBytes: number,
  providers?: AttachmentProviderPolicies,
) {
  const key = config?.baseUrl == null ? null : attachmentProviderKey(config.baseUrl);
  const provider = key === null ? undefined : providers?.get(key);
  return {
    protocol: config?.protocol ?? null,
    model: config?.model ?? null,
    catalog,
    ...(provider === undefined ? {} : { providerModels: provider.models }),
    ...(config?.imageInput == null ? {} : { imageInput: config.imageInput }),
    ...(config?.pdfInput == null ? {} : { pdfInput: config.pdfInput }),
    nativePdfMaxBytes: Math.min(
      nativePdfMaxBytes,
      provider?.nativePdfMaxBytes ?? nativePdfMaxBytes,
    ),
  };
}

export function resolveAttachmentDelivery(input: {
  attachment: Attachment;
  protocol: SupportedProtocol | null;
  model: string | null;
  catalog: CapabilityCatalog;
  providerModels?: CapabilityCatalog;
  imageInput?: ProviderInputOverride;
  pdfInput?: ProviderInputOverride;
  nativePdfMaxBytes: number;
}): AttachmentDelivery {
  const { attachment, protocol, model, catalog, nativePdfMaxBytes } = input;
  if (protocol === null || model === null) return { mode: "path", reason: "unconfigured" };
  const override =
    attachment.kind === "image"
      ? input.imageInput
      : attachment.kind === "pdf"
        ? input.pdfInput
        : undefined;
  const capability = resolveInputCapability(
    protocol,
    model,
    attachment.kind,
    catalog,
    input.providerModels,
    override === undefined || override === "auto" ? undefined : override,
  );
  if (capability === "unknown") return { mode: "path", reason: "unknown" };
  if (capability !== "supported") return { mode: "path", reason: "unsupported" };
  if (attachment.kind === "image") {
    if (!isNativeImageType(attachment.mediaType)) return { mode: "path", reason: "unsupported" };
    if (attachment.bytes > NATIVE_IMAGE_MAX_BYTES) return { mode: "path", reason: "too_large" };
  }
  if (attachment.kind === "pdf" && attachment.bytes > nativePdfMaxBytes)
    return { mode: "path", reason: "too_large" };
  return { mode: "native", reason: "supported" };
}
