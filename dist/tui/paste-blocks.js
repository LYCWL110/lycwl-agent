const PASTE_BLOCK_LINES = 10;
const PASTE_BLOCK_CHARS = 800;
export function pasteLineCount(text) {
    const trimmed = text.replace(/\r\n?/gu, "\n").replace(/\n+$/u, "");
    return trimmed.length === 0 ? 0 : trimmed.split("\n").length;
}
export function shouldFoldPaste(text) {
    return pasteLineCount(text) > PASTE_BLOCK_LINES || text.length > PASTE_BLOCK_CHARS;
}
export function pasteLabel(text) {
    return `[pasted ${pasteLineCount(text)} line(s)]`;
}
/** Quote a path for the message text, matching Miyu's shell-style blocks. */
export function quoteShellPath(path) {
    return path.includes(" ") || path.includes("'") || path.includes('"')
        ? `'${path.replaceAll("'", "'\\''")}'`
        : path;
}
export function expandPastedBlocks(text, blocks) {
    if (blocks.length === 0)
        return text;
    let out = "";
    let at = 0;
    for (const block of blocks) {
        const found = text.indexOf(block.label, at);
        if (found < 0)
            continue;
        out += text.slice(at, found);
        out += block.text;
        at = found + block.label.length;
    }
    return out + text.slice(at);
}
