import { resolveInputCapability } from "./capabilities.js";
export function resolveAttachmentDelivery(input) {
    const { attachment, protocol, model, catalog, nativePdfMaxBytes } = input;
    if (protocol === null || model === null)
        return { mode: "path", reason: "unconfigured" };
    const capability = resolveInputCapability(protocol, model, attachment.kind, catalog);
    if (capability === "unknown")
        return { mode: "path", reason: "unknown" };
    if (capability !== "supported")
        return { mode: "path", reason: "unsupported" };
    if (attachment.kind === "pdf" && attachment.bytes > nativePdfMaxBytes)
        return { mode: "path", reason: "too_large" };
    return { mode: "native", reason: "supported" };
}
