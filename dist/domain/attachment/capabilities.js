export function attachmentProviderKey(baseUrl) {
    try {
        const url = new URL(baseUrl);
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
            return null;
        return url.href.replace(/\/+$/u, "").replace(/\/v1(?:beta)?$/iu, "");
    }
    catch {
        return null;
    }
}
const PROTOCOL_MODALITIES = {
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
export function resolveInputCapability(protocol, model, kind, catalog, providerModels) {
    if (kind === "text" || kind === "binary")
        return "unsupported";
    if (!PROTOCOL_MODALITIES[protocol].includes(kind))
        return "unsupported";
    const declared = providerModels?.get(model) ?? catalog.get(model);
    if (declared === undefined)
        return "unknown";
    return declared.has(kind) ? "supported" : "unsupported";
}
export function supportsNativeInput(protocol, model, kind, catalog = new Map(), providerModels) {
    return resolveInputCapability(protocol, model, kind, catalog, providerModels) === "supported";
}
