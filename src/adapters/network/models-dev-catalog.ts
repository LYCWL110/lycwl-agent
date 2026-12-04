import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type { CapabilityCatalog, InputModality } from "../../domain/attachment/capabilities.ts";

const MODELS_DEV_URL = "https://models.dev/api.json";
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type ModelsDevLoadOptions = Readonly<{
  cacheFile: string;
  fetch?: typeof fetch;
  /** Defaults to 24 hours. */
  maxAgeMs?: number;
  now?: () => number;
}>;

/**
 * Load models.dev capabilities from cache. A fresh cache is used as-is; a stale
 * cache is refreshed when possible and remains the offline fallback.
 */
export async function loadModelsDevCatalog(
  options: ModelsDevLoadOptions,
): Promise<CapabilityCatalog> {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options.now ?? Date.now;
  const cached = await readCache(options.cacheFile, maxAgeMs, now());

  if (cached !== null && !cached.stale) return cached.catalog;

  const fetchImpl = options.fetch ?? fetch;
  try {
    const response = await fetchImpl(MODELS_DEV_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return cached?.catalog ?? new Map();
    const body = await response.text();
    const parsed = parseModelsDevCatalog(body);
    if (parsed.size === 0) return cached?.catalog ?? new Map();
    await mkdir(path.dirname(options.cacheFile), { recursive: true, mode: 0o700 });
    await writeFile(options.cacheFile, body, { mode: 0o600 });
    return parsed;
  } catch {
    return cached?.catalog ?? new Map();
  }
}

async function readCache(
  file: string,
  maxAgeMs: number,
  nowMs: number,
): Promise<Readonly<{ catalog: CapabilityCatalog; stale: boolean }> | null> {
  try {
    const [body, info] = await Promise.all([readFile(file, "utf8"), stat(file)]);
    const parsed = parseModelsDevCatalog(body);
    if (parsed.size === 0) return null;
    return { catalog: parsed, stale: nowMs - info.mtimeMs > maxAgeMs };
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
    else if (normalized === "image" || normalized.startsWith("image/")) values.add("image");
    else if (normalized === "pdf" || normalized === "application/pdf") values.add("pdf");
    else if (normalized === "audio" || normalized.startsWith("audio/")) values.add("audio");
    else if (normalized === "video" || normalized.startsWith("video/")) values.add("video");
  }
  return values;
}

function sameModalities(
  left: ReadonlySet<InputModality>,
  right: ReadonlySet<InputModality>,
): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}
