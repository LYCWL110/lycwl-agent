import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseJsonc, toPlainValue } from "../domain/config/jsonc.js";
export const CAPABILITY_OVERRIDES_FILE = "capabilities.jsonc";
const MODALITIES = new Set(["text", "image", "pdf", "audio", "video"]);
/**
 * Optional per-model input overrides. The file is user-owned and takes
 * precedence over models.dev:
 *
 * { "models": { "model-id": ["text", "image", "pdf"] } }
 */
export async function loadCapabilityOverrides(configDirectory) {
    let text;
    try {
        text = await readFile(path.join(configDirectory, CAPABILITY_OVERRIDES_FILE), "utf8");
    }
    catch {
        return new Map();
    }
    const parsed = parseJsonc(text);
    if (!parsed.ok)
        return new Map();
    const value = toPlainValue(parsed.value);
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return new Map();
    const models = value["models"];
    if (typeof models !== "object" || models === null || Array.isArray(models))
        return new Map();
    const catalog = new Map();
    for (const [model, raw] of Object.entries(models)) {
        if (!Array.isArray(raw))
            continue;
        const modalities = new Set();
        for (const entry of raw) {
            if (typeof entry === "string" && MODALITIES.has(entry))
                modalities.add(entry);
        }
        catalog.set(model, modalities);
    }
    return catalog;
}
export function mergeCapabilityCatalogs(base, overrides) {
    const merged = new Map(base);
    for (const [model, modalities] of overrides)
        merged.set(model, modalities);
    return merged;
}
