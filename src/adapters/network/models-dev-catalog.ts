import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { CapabilityCatalog, InputModality } from "../../domain/attachment/capabilities.ts";

const MODELS_DEV_URL = "https://models.dev/api.json";

export type ModelsDevLoadOptions = Readonly<{
  cacheFile: string;
  fetch?: typeof fetch;
}>;

/**
 * Load models.dev capabilities from cache, fetching only when the cache is
 * missing. A stale cache is still usable offline; the next successful startup
 * refreshes it.
 */
export async function loadModelsDevCatalog(
  options: ModelsDevLoadOptions,
): Promise<CapabilityCatalog> {
  const cached = await readCache(options.cacheFile);
  if (cached !== null) return cached;

  const fetchImpl = options.fetch ?? fetch;
  try {
    const response = await fetchImpl(MODELS_DEV_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return new Map();
    const body = await response.text();
    const parsed = parseModelsDevCatalog(body);
    if (parsed.size === 0) return parsed;
    await mkdir(path.dirname(options.cacheFile), { recursive: true, mode: 0o700 });
    await writeFile(options.cacheFile, body, { mode: 0o600 });
    return parsed;
  } catch {
    return new Map();
  }
}

async function readCache(file: string): Promise<CapabilityCatalog | null> {
  try {
    const body = await readFile(file, "utf8");
    const parsed = parseModelsDevCatalog(body);
    return parsed.size === 0 ? null : parsed;
  } catch {
    return null;
  }
}

export function parseModelsDevCatalog(bodyText: string): CapabilityCatalog {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText) as unknown;
  } catch {
    return new Map();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return new Map();

  const catalog = new Map<string, ReadonlySet<InputModality>>();
  const conflicts = new Set<string>();
  for (const provider of Object.values(parsed as Record<string, unknown>)) {
    if (typeof provider !== "object" || provider === null) continue;
    const models = (provider as Record<string, unknown>)["models"];
    if (typeof models !== "object" || models === null || Array.isArray(models)) continue;
    for (const [id, model] of Object.entries(models as Record<string, unknown>)) {
      if (typeof model !== "object" || model === null) continue;
      const modalities = inputModalitiesOf(model as Record<string, unknown>);
      if (modalities === null) continue;
      const previous = catalog.get(id);
      if (previous !== undefined) {
        if (!sameModalities(previous, modalities)) {
          conflicts.add(id);
          catalog.delete(id);
        }
        continue;
      }
      if (conflicts.has(id)) continue;
      catalog.set(id, modalities);
    }
  }
  return catalog;
}

function inputModalitiesOf(model: Record<string, unknown>): ReadonlySet<InputModality> | null {
  const modalities = model["modalities"];
  if (typeof modalities !== "object" || modalities === null) return null;
  const input = (modalities as Record<string, unknown>)["input"];
  if (!Array.isArray(input)) return null;
  const values = new Set<InputModality>();
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const normalized = raw.toLowerCase();
    if (normalized === "text") values.add("text");
    else if (normalized.startsWith("image/")) values.add("image");
    else if (normalized === "application/pdf") values.add("pdf");
    else if (normalized.startsWith("audio/")) values.add("audio");
    else if (normalized.startsWith("video/")) values.add("video");
  }
  return values;
}

function sameModalities(
  left: ReadonlySet<InputModality>,
  right: ReadonlySet<InputModality>,
): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}
