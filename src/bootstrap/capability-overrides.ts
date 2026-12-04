import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  type AttachmentProviderPolicies,
  attachmentProviderKey,
  type CapabilityCatalog,
  type InputModality,
} from "../domain/attachment/capabilities.ts";
import { parseJsonc, toPlainValue } from "../domain/config/jsonc.ts";

export const CAPABILITY_OVERRIDES_FILE = "capabilities.jsonc";

const MODALITIES: ReadonlySet<string> = new Set(["text", "image", "pdf", "audio", "video"]);

/**
 * Optional per-model input overrides. The file is user-owned and takes
 * precedence over models.dev:
 *
 * { "models": { "model-id": ["text", "image", "pdf"] } }
 */
export async function loadCapabilityOverrides(configDirectory: string): Promise<{
  models: CapabilityCatalog;
  providers: AttachmentProviderPolicies;
}> {
  const providers = new Map<string, { models: CapabilityCatalog; nativePdfMaxBytes?: number }>();
  let text: string;
  try {
    text = await readFile(path.join(configDirectory, CAPABILITY_OVERRIDES_FILE), "utf8");
  } catch {
    return { models: new Map(), providers };
  }
  const parsed = parseJsonc(text);
  const value = parsed.ok ? asRecord(toPlainValue(parsed.value)) : null;
  for (const [baseUrl, raw] of Object.entries(asRecord(value?.["providers"]) ?? {})) {
    const key = attachmentProviderKey(baseUrl);
    const provider = asRecord(raw);
    if (key === null || provider === null) continue;
    const max = provider["nativePdfMaxBytes"];
    providers.set(key, {
      models: readModelOverrides(provider["models"]),
      ...(typeof max === "number" && Number.isSafeInteger(max) && max > 0
        ? { nativePdfMaxBytes: max }
        : {}),
    });
  }
  return { models: readModelOverrides(value?.["models"]), providers };
}

function readModelOverrides(value: unknown): CapabilityCatalog {
  const catalog = new Map<string, ReadonlySet<InputModality>>();
  for (const [model, raw] of Object.entries(asRecord(value) ?? {})) {
    if (!Array.isArray(raw)) continue;
    const modalities = new Set<InputModality>();
    for (const entry of raw) {
      if (typeof entry === "string" && MODALITIES.has(entry))
        modalities.add(entry as InputModality);
    }
    catalog.set(model, modalities);
  }
  return catalog;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function mergeCapabilityCatalogs(
  base: CapabilityCatalog,
  overrides: CapabilityCatalog,
): CapabilityCatalog {
  const merged = new Map(base);
  for (const [model, modalities] of overrides) merged.set(model, modalities);
  return merged;
}
