const PASTE_BLOCK_LINES = 10;
const PASTE_BLOCK_CHARS = 800;

/**
 * Long terminal/clipboard text is folded into a label in the composer and
 * restored only when the message is sent. This keeps the editor responsive and
 * stops one paste from pushing the input box off screen.
 */
export type PastedBlock = Readonly<{ label: string; text: string }>;

export function pasteLineCount(text: string): number {
  const trimmed = text.replace(/\r\n?/gu, "\n").replace(/\n+$/u, "");
  return trimmed.length === 0 ? 0 : trimmed.split("\n").length;
}

export function shouldFoldPaste(text: string): boolean {
  return pasteLineCount(text) > PASTE_BLOCK_LINES || text.length > PASTE_BLOCK_CHARS;
}

export function pasteLabel(text: string): string {
  return `[pasted ${pasteLineCount(text)} line(s)]`;
}

/** Quote a path for the message text, matching Miyu's shell-style blocks. */
export function quoteShellPath(path: string): string {
  return path.includes(" ") || path.includes("'") || path.includes('"')
    ? `'${path.replaceAll("'", "'\\''")}'`
    : path;
}

export function expandPastedBlocks(text: string, blocks: readonly PastedBlock[]): string {
  if (blocks.length === 0) return text;
  let out = "";
  let at = 0;
  for (const block of blocks) {
    const found = text.indexOf(block.label, at);
    if (found < 0) continue;
    out += text.slice(at, found);
    out += block.text;
    at = found + block.label.length;
  }
  return out + text.slice(at);
}
