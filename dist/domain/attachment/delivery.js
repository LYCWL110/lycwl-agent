import { isNativeImageType } from "./attachment.js";
import { attachmentProviderKey, resolveInputCapability, } from "./capabilities.js";
import { NATIVE_IMAGE_MAX_BYTES } from "./limits.js";
export function createAttachmentDeliveryBudget(policy) {
    let remainingBytes = Math.max(16 * 1024 * 1024, policy.nativePdfMaxBytes);
    let remainingImages = 6;
    return {
        describe(attachment) {
            const delivery = resolveAttachmentDelivery({ ...policy, attachment });
            if (delivery.mode === "path")
                return delivery;
            if (attachment.bytes === 0)
                return { mode: "path", reason: "empty" };
            if (attachment.kind === "image" && remainingImages === 0)
                return { mode: "path", reason: "image_count" };
            if (attachment.bytes > remainingBytes)
                return { mode: "path", reason: "batch_bytes" };
            return delivery;
        },
        add(attachment, bytes) {
            remainingBytes -= bytes;
            if (attachment.kind === "image")
                remainingImages -= 1;
        },
    };
}
export function planAttachmentDelivery(attachments, policy) {
    const budget = createAttachmentDeliveryBudget(policy);
    return attachments.map((attachment) => {
        const delivery = budget.describe(attachment);
        if (delivery.mode === "native")
            budget.add(attachment, attachment.bytes);
        return delivery;
    });
}
export function getAttachmentDeliveryPolicy(config, catalog, nativePdfMaxBytes, providers) {
    const key = config?.baseUrl == null ? null : attachmentProviderKey(config.baseUrl);
    const provider = key === null ? undefined : providers?.get(key);
    return {
        protocol: config?.protocol ?? null,
        model: config?.model ?? null,
        catalog,
        ...(provider === undefined ? {} : { providerModels: provider.models }),
        ...(config?.imageInput == null ? {} : { imageInput: config.imageInput }),
        ...(config?.pdfInput == null ? {} : { pdfInput: config.pdfInput }),
        nativePdfMaxBytes: Math.min(nativePdfMaxBytes, provider?.nativePdfMaxBytes ?? nativePdfMaxBytes),
    };
}
export function resolveAttachmentDelivery(input) {
    const { attachment, protocol, model, catalog, nativePdfMaxBytes } = input;
    if (protocol === null || model === null)
        return { mode: "path", reason: "unconfigured" };
    const override = attachment.kind === "image"
        ? input.imageInput
        : attachment.kind === "pdf"
            ? input.pdfInput
            : undefined;
    const capability = resolveInputCapability(protocol, model, attachment.kind, catalog, input.providerModels, override === undefined || override === "auto" ? undefined : override);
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
