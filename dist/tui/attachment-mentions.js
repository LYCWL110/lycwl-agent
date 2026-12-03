const MENTION_PATTERN = /(?:^|\s)@(?:"([^"]+)"|([^\s]+))/gu;
export function looksLikeMentionPath(value) {
    return (value.startsWith("/") ||
        value.startsWith("./") ||
        value.startsWith("../") ||
        value.startsWith("~/") ||
        /^[A-Za-z]:[\\/]/u.test(value) ||
        value.includes("/") ||
        value.includes("\\"));
}
export function extractMentionPaths(text) {
    const paths = [];
    MENTION_PATTERN.lastIndex = 0;
    for (const match of text.matchAll(MENTION_PATTERN)) {
        const value = match[1] ?? match[2] ?? "";
        if (looksLikeMentionPath(value))
            paths.push(value);
    }
    return paths;
}
export function removeMentionPaths(text) {
    MENTION_PATTERN.lastIndex = 0;
    return text
        .replace(MENTION_PATTERN, (match, quoted, bare) => looksLikeMentionPath(quoted ?? bare ?? "") ? "" : match)
        .trim();
}
/**
 * Recognize a path dropped into the terminal.
 *
 * Terminals do not deliver drag-and-drop events; they paste. A `file:` URI or a
 * single quoted path is the shape a drop produces, so it becomes an attachment
 * instead of task text. Anything ambiguous stays ordinary text.
 */
export function dragDropPath(text) {
    const trimmed = text.trim();
    const file = /^file:\/\/([^/]*)(\/.*)$/iu.exec(trimmed);
    if (file !== null) {
        const host = file[1] ?? "";
        // A UNC host would make the process read a network share; keep it textual.
        if (host.length > 0 && host.toLowerCase() !== "localhost")
            return null;
        let decoded;
        try {
            decoded = decodeURIComponent(file[2] ?? "");
        }
        catch {
            return null;
        }
        const windowsDrive = /^\/([A-Za-z]:[\\/].*)$/u.exec(decoded);
        return windowsDrive?.[1]?.replace(/\//gu, "\\") ?? decoded;
    }
    if (trimmed.length >= 2) {
        const first = trimmed[0];
        const last = trimmed[trimmed.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
            const inner = trimmed.slice(1, -1);
            if (inner.length > 0 && looksLikeMentionPath(inner))
                return inner;
        }
    }
    return null;
}
