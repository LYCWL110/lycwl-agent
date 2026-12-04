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
        const uri = fileUriPath(line);
        if (uri !== null) {
            paths.push(uri);
            continue;
        }
        if (/^file:\/\//iu.test(line))
            return null;
        const stripped = stripMatchingQuotes(line);
        const quoted = /^(['"])([\s\S]*)\1$/u.exec(line);
        if (quoted !== null &&
            looksLikeMentionPath(quoted[2] ?? "") &&
            !quoted[2]?.includes(quoted[1] ?? "")) {
            paths.push(quoted[2] ?? "");
            continue;
        }
        // An unquoted Windows or POSIX path may contain backslashes and spaces;
        // keep the whole line rather than letting shell escaping eat them.
        if ((stripped.startsWith("/") ||
            stripped.startsWith("./") ||
            stripped.startsWith("../") ||
            stripped.startsWith("~/") ||
            stripped.startsWith("\\\\") ||
            /^[A-Za-z]:[\\/]/u.test(stripped)) &&
            !line.startsWith("'") &&
            !line.startsWith('"') &&
            !line.includes("'") &&
            !line.includes('"')) {
            paths.push(stripped);
            continue;
        }
        const words = shellWords(line);
        if (words === null || words.length === 0)
            return null;
        for (const word of words) {
            const fromUri = fileUriPath(word);
            if (fromUri === null && /^file:\/\//iu.test(word))
                return null;
            const path = fromUri ?? word;
            if (!looksLikeMentionPath(path))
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
function stripMatchingQuotes(value) {
    if (value.length >= 2) {
        const first = value[0];
        const last = value[value.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'"))
            return value.slice(1, -1);
    }
    return value;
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
            else if (quote === '"' && character === "\\") {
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
        else if (character === "\\") {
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
