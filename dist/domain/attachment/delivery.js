import { isNativeImageType } from "./attachment.js";
import { attachmentProviderKey, resolveInputCapability, } from "./capabilities.js";
import { NATIVE_IMAGE_MAX_BYTES } from "./limits.js";
export function getAttachmentDeliveryPolicy(config, catalog, nativePdfMaxBytes, providers) {
    const key = config?.baseUrl == null ? null : attachmentProviderKey(config.baseUrl);
    const provider = key === null ? undefined : providers?.get(key);
    return {
        protocol: config?.protocol ?? null,
        model: config?.model ?? null,
        catalog,
        ...(provider === undefined ? {} : { providerModels: provider.models }),
        nativePdfMaxBytes: Math.min(nativePdfMaxBytes, provider?.nativePdfMaxBytes ?? nativePdfMaxBytes),
    };
}
export function resolveAttachmentDelivery(input) {
    const { attachment, protocol, model, catalog, nativePdfMaxBytes } = input;
    if (protocol === null || model === null)
        return { mode: "path", reason: "unconfigured" };
    const capability = resolveInputCapability(protocol, model, attachment.kind, catalog, input.providerModels);
    if (capability === "unknown")
        return { mode: "path", reason: "unknown" };
    if (capability !== "supported")
        return { mode: "path", reason: "unsupported" };
    if (attachment.kind === "image") {
        if (!isNativeImageType(attachment.mediaType))
            return { mode: "path", reason: "unsupported" };
        if (attachment.bytes > NATIVE_IMAGE_MAX_BYTES)
            return { mode: "path", reason: "too_large" };
    }
    if (attachment.kind === "pdf" && attachment.bytes > nativePdfMaxBytes)
        return { mode: "path", reason: "too_large" };
    return { mode: "native", reason: "supported" };
}
