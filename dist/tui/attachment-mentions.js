const MENTION_PATTERN = /(?:^|\s)(?:@(?:"((?:[^"]|"")+)"(?=\s|$)|([^"\s]\S*))|(file:\/\/\S+))/giu;
export function editablePath(path) {
    const windows = /^[A-Za-z]:[\\/]/u.test(path);
    if (!windows && !path.startsWith("/")) {
        const relative = looksLikeMentionPath(path) ? path : `./${path}`;
        return /[\s"]/u.test(relative) ? `@"${relative.replaceAll('"', '""')}"` : `@${relative}`;
    }
    const absolute = windows ? `/${path.replaceAll("\\", "/")}` : path;
    return `file://${absolute.replace(/[\s%?#"\p{Control}]/gu, encodeURIComponent)}`;
}
export function looksLikeMentionPath(value) {
    return (value.startsWith("/") ||
        value.startsWith("./") ||
        value.startsWith("../") ||
        value.startsWith("~/") ||
        /^[A-Za-z]:[\\/]/u.test(value) ||
        value.includes("/") ||
        value.includes("\\"));
}
function mentionPath(quoted, bare, uri) {
    const value = quoted?.replaceAll('""', '"') ?? bare ?? uri ?? "";
    if (/^file:\/\//iu.test(value))
        return fileUriPath(value);
    return looksLikeMentionPath(value) ? value : null;
}
export function extractMentionPaths(text) {
    const paths = [];
    MENTION_PATTERN.lastIndex = 0;
    for (const match of text.matchAll(MENTION_PATTERN)) {
        const path = mentionPath(match[1], match[2], match[3]);
        if (path !== null)
            paths.push(path);
    }
    return paths;
}
export function removeMentionPaths(text, only) {
    MENTION_PATTERN.lastIndex = 0;
    return text
        .replace(MENTION_PATTERN, (match, quoted, bare, uri) => {
        const path = mentionPath(quoted, bare, uri);
        return path !== null && (only === undefined || path === only) ? "" : match;
    })
        .trim();
}
/**
 * Recognize paths dropped into the terminal.
 *
 * Terminals do not deliver drag-and-drop events; they paste. Kitty emits one
 * absolute path per line, others quote/escape each path, and browsers use
 * `file:` URIs. Every token must look like a path; otherwise the paste stays
 * ordinary text.
 */
export function dragDropPaths(text) {
    const lines = text
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    if (lines.length === 0)
        return null;
    const paths = [];
    for (const line of lines) {
        // Split unquoted drops only at another path start. A lone path can contain spaces.
        if (!/(?:^|\s)['"]/u.test(line) &&
            /^(?:\/|\.\.?\/|~\/|[A-Za-z]:[\\/]|\\\\|file:\/\/)/iu.test(line)) {
            const parts = line.split(/(?<![\\\s])\s+(?=\/|\.\.?\/|~\/|[A-Za-z]:[\\/]|\\\\|file:\/\/)/iu);
            for (const part of parts) {
                const uri = fileUriPath(part);
                if (uri === null && /^file:\/\//iu.test(part))
                    return null;
                paths.push(uri ?? part.replace(/\\ /gu, " "));
            }
            continue;
        }
        const words = shellWords(line);
        if (words === null || words.length === 0)
            return null;
        for (const word of words) {
            if (/^[a-z][a-z\d+.-]*:\/\//iu.test(word) && !/^file:\/\//iu.test(word))
                return null;
            const fromUri = fileUriPath(word);
            if (fromUri === null && /^file:\/\//iu.test(word))
                return null;
            const path = fromUri ?? word;
            if (!path.includes("/") && !/^(?:[A-Za-z]:\\|\\\\|\.\.?\\|~\\)|\\[^\\]+\.[^\\]+$/u.test(path))
                return null;
            paths.push(path);
        }
    }
    return [...new Set(paths)];
}
/** Kept for callers that only need the first dropped path. */
export function dragDropPath(text) {
    return dragDropPaths(text)?.[0] ?? null;
}
function fileUriPath(value) {
    const match = /^file:\/\/([^/]*)(\/.*)$/iu.exec(value);
    if (match === null)
        return null;
    const host = match[1] ?? "";
    if (host.length > 0 && host.toLowerCase() !== "localhost")
        return null;
    let decoded;
    try {
        decoded = decodeURIComponent(match[2] ?? "");
    }
    catch {
        return null;
    }
    const windowsDrive = /^\/([A-Za-z]:[\\/].*)$/u.exec(decoded);
    return windowsDrive?.[1]?.replace(/\//gu, "\\") ?? decoded;
}
/** Shell-like splitting: quotes group, backslash escapes the next character. */
function shellWords(text) {
    const words = [];
    let word = "";
    let quote = null;
    let open = false;
    const characters = [...text];
    for (let index = 0; index < characters.length; index += 1) {
        const character = characters[index] ?? "";
        if (quote !== null) {
            if (character === quote) {
                quote = null;
            }
            else if (quote === '"' &&
                character === "\\" &&
                characters[index + 1] === '"' &&
                !/^(?:[A-Za-z]:|\\\\)/u.test(word)) {
                index += 1;
                word += characters[index] ?? "";
            }
            else {
                word += character;
            }
            continue;
        }
        if (character === "'" || character === '"') {
            quote = character;
            open = true;
        }
        else if (character === "\\" && /[\s'"]/u.test(characters[index + 1] ?? "")) {
            index += 1;
            word += characters[index] ?? "";
            open = true;
        }
        else if (/\s/u.test(character)) {
            if (open || word.length > 0)
                words.push(word);
            word = "";
            open = false;
        }
        else {
            word += character;
            open = true;
        }
    }
    if (quote !== null)
        return null;
    if (open || word.length > 0)
        words.push(word);
    return words;
}
