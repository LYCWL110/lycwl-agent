import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { IMAGE_NORMALIZE } from "../../domain/media/image-normalize.ts";
import { filterChildEnvironment } from "../../domain/process/shell.ts";
import type { ClipboardReader, ClipboardResult } from "../windows/clipboard-image.ts";

const run = promisify(execFile);

export function createClipboardReader(
  options: Readonly<{
    environment: Readonly<Record<string, string>>;
    execute?: (
      command: string,
      args: readonly string[],
      env: Record<string, string>,
    ) => Promise<Buffer>;
  }>,
): ClipboardReader {
  const environment = filterChildEnvironment(options.environment, {}, { platform: "linux" })
    .environment as Record<string, string>;
  const execute =
    options.execute ??
    (async (command, args, env) => {
      const { stdout } = await run(command, [...args], {
        env,
        timeout: 10_000,
        maxBuffer: IMAGE_NORMALIZE.maxBase64Bytes,
        encoding: "buffer",
      });
      return stdout;
    });
  const wayland = Boolean(environment["WAYLAND_DISPLAY"]);
  const hasDisplay = wayland || Boolean(environment["DISPLAY"]);

  async function executeFirst(
    candidates: readonly (readonly [string, readonly string[]])[],
  ): Promise<Buffer | null> {
    for (const [command, args] of candidates) {
      try {
        return await execute(command, [...args], environment);
      } catch {
        // Try the next clipboard utility.
      }
    }
    return null;
  }

  return {
    async readImage(): Promise<ClipboardResult> {
      const executable = wayland ? "wl-paste" : "xclip";
      if (!hasDisplay) return { kind: "unavailable" };
      try {
        const bytes = await execute(
          executable,
          wayland
            ? ["--no-newline", "--type", "image/png"]
            : ["-selection", "clipboard", "-t", "image/png", "-o"],
          environment,
        );
        if (bytes.length === 0) return { kind: "empty" };
        if (
          bytes.length < 24 ||
          bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
          bytes.toString("ascii", 12, 16) !== "IHDR"
        )
          return { kind: "unavailable" };
        const base64 = bytes.toString("base64");
        if (
          base64.length > IMAGE_NORMALIZE.maxBase64Bytes ||
          bytes.readUInt32BE(16) > IMAGE_NORMALIZE.maxWidth ||
          bytes.readUInt32BE(20) > IMAGE_NORMALIZE.maxHeight
        )
          return { kind: "too_large" };
        return { kind: "image", image: { mediaType: "image/png", base64 } };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return {
          kind: code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "too_large" : "unavailable",
        };
      }
    },

    async readFiles(): Promise<readonly string[]> {
      if (!hasDisplay) return [];
      const bytes = await executeFirst(
        wayland
          ? [
              ["wl-paste", ["--no-newline", "--type", "text/uri-list"]],
              ["xclip", ["-selection", "clipboard", "-t", "text/uri-list", "-o"]],
            ]
          : [["xclip", ["-selection", "clipboard", "-t", "text/uri-list", "-o"]]],
      );
      if (bytes === null) return [];
      return parseFileUris(bytes.toString("utf8"));
    },

    async readText(): Promise<string | null> {
      if (!hasDisplay) return null;
      const bytes = await executeFirst(
        wayland
          ? [
              ["wl-paste", ["--no-newline"]],
              ["xclip", ["-selection", "clipboard", "-o"]],
            ]
          : [["xclip", ["-selection", "clipboard", "-o"]]],
      );
      if (bytes === null) return null;
      const text = bytes.toString("utf8");
      return text.length === 0 ? null : text;
    },
  };
}

function parseFileUris(text: string): readonly string[] {
  const files: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const value = line.trim();
    if (!value.startsWith("file://")) continue;
    try {
      const url = new URL(value);
      if (url.host !== "" && url.host.toLowerCase() !== "localhost") continue;
      const file = decodeURIComponent(url.pathname);
      if (file.length > 0 && !files.includes(file)) files.push(file);
    } catch {
      // Ignore malformed entries; a partially broken list is still useful.
    }
  }
  return files;
}
