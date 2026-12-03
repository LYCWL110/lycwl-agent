const MENTION_PATTERN = /(?:^|\s)@(?:"([^"]+)"|([^\s]+))/gu;

export function looksLikeMentionPath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("~/") ||
    /^[A-Za-z]:[\\/]/u.test(value) ||
    value.includes("/") ||
    value.includes("\\")
  );
}

export function extractMentionPaths(text: string): readonly string[] {
  const paths: string[] = [];
  MENTION_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const value = match[1] ?? match[2] ?? "";
    if (looksLikeMentionPath(value)) paths.push(value);
  }
  return paths;
}

export function removeMentionPaths(text: string): string {
  MENTION_PATTERN.lastIndex = 0;
  return text
    .replace(MENTION_PATTERN, (match, quoted, bare) =>
      looksLikeMentionPath(quoted ?? bare ?? "") ? "" : match,
    )
    .trim();
}
