/**
 * Info-ZIP wildcard matching and safe path validation helpers.
 */

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/**
 * Iterative Info-ZIP wildcard matcher (no regex backtracking).
 * In Info-ZIP zip/unzip, `*` matches any sequence including `/`, `?` matches
 * any single character, `[...]` matches character classes, and `\` escapes.
 */
function matchZipPattern(text: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let starPi = -1;
  let starTi = 0;

  while (ti < text.length) {
    if (pi < pattern.length) {
      const pc = pattern[pi];
      if (pc === "*") {
        starPi = pi++;
        starTi = ti;
        continue;
      }
      if (pc === "?") {
        ti++;
        pi++;
        continue;
      }
      if (pc === "\\") {
        if (pi + 1 < pattern.length && text[ti] === pattern[pi + 1]) {
          ti++;
          pi += 2;
          continue;
        }
      } else if (pc === "[") {
        const cls = matchCharClass(pattern, pi, text[ti]);
        if (cls !== null) {
          if (cls.matched) {
            ti++;
            pi = cls.nextIndex;
            continue;
          }
        } else if (text[ti] === "[") {
          ti++;
          pi++;
          continue;
        }
      } else if (pc === text[ti]) {
        ti++;
        pi++;
        continue;
      }
    }

    if (starPi !== -1) {
      pi = starPi + 1;
      starTi++;
      ti = starTi;
      continue;
    }

    return false;
  }

  while (pi < pattern.length && pattern[pi] === "*") {
    pi++;
  }
  return pi === pattern.length;
}

function matchCharClass(
  pattern: string,
  start: number,
  ch: string,
): { matched: boolean; nextIndex: number } | null {
  let i = start + 1;
  if (i >= pattern.length) return null;

  let negate = false;
  if (pattern[i] === "!" || pattern[i] === "^") {
    negate = true;
    i++;
  }

  let matched = false;
  let first = true;
  while (i < pattern.length) {
    if (pattern[i] === "]" && !first) {
      return { matched: negate ? !matched : matched, nextIndex: i + 1 };
    }
    first = false;

    let lo = pattern[i];
    if (lo === "\\" && i + 1 < pattern.length) {
      i++;
      lo = pattern[i];
    }

    if (
      i + 2 < pattern.length &&
      pattern[i + 1] === "-" &&
      pattern[i + 2] !== "]"
    ) {
      let hi = pattern[i + 2];
      i += 3;
      if (hi === "\\" && i < pattern.length) {
        hi = pattern[i];
        i++;
      }
      if (ch >= lo && ch <= hi) {
        matched = true;
      }
    } else {
      if (ch === lo) {
        matched = true;
      }
      i++;
    }
  }

  return null;
}

export function matchesAnyZipPattern(
  name: string,
  patterns: readonly string[],
  isDirectory = false,
): boolean {
  const withoutSlash =
    isDirectory && name.endsWith("/") ? name.slice(0, -1) : name;
  for (const pattern of patterns) {
    if (matchZipPattern(name, pattern)) return true;
    if (isDirectory && withoutSlash !== name) {
      if (matchZipPattern(withoutSlash, pattern)) return true;
    }
  }
  return false;
}

/**
 * Normalize a source path into a PKZIP archive member name.
 * Strips leading `/` and `./`, collapses redundant slashes, and ensures
 * directories carry a trailing `/`.
 */
export function normalizeZipMemberName(
  inputPath: string,
  isDirectory: boolean,
): string {
  const rawParts = inputPath.split("/");
  const parts: string[] = [];
  for (const part of rawParts) {
    if (part === "" || part === ".") continue;
    parts.push(part);
  }
  if (parts.length === 0) return "";
  const joined = parts.join("/");
  return isDirectory ? `${joined}/` : joined;
}

/**
 * Validate an archive member name before extraction.
 * Rejects absolute paths, Windows drive prefixes, backslashes, NUL bytes,
 * and any `..` traversal component.
 */
export function validateSafeExtractPath(
  rawName: string,
  junkPaths: boolean,
): { safePath?: string; error?: string } {
  if (rawName.includes("\0")) {
    return { error: "Path contains NUL byte" };
  }
  if (rawName.length === 0) {
    return { error: "Empty archive entry name" };
  }
  if (
    rawName.startsWith("/") ||
    rawName.startsWith("\\") ||
    WINDOWS_DRIVE_RE.test(rawName)
  ) {
    return { error: "Absolute path is not allowed" };
  }

  const parts = rawName.split(/[/\\]/);
  const cleanParts: string[] = [];
  for (const part of parts) {
    if (part === "..") {
      return { error: "Path contains '..'" };
    }
    if (part === "" || part === ".") continue;
    cleanParts.push(part);
  }

  if (rawName.includes("\\")) {
    return { error: "Path contains backslash" };
  }

  if (cleanParts.length === 0) {
    return { error: "Invalid archive entry name" };
  }

  if (junkPaths) {
    const base = cleanParts[cleanParts.length - 1];
    if (!base || base === "." || base === "..") {
      return { error: "Invalid archive entry name" };
    }
    return { safePath: base };
  }

  return { safePath: cleanParts.join("/") };
}

/**
 * Validate a symlink target stored inside a ZIP archive.
 */
export function isUnsafeSymlinkTarget(target: string): boolean {
  if (target.length === 0 || target.length > 4096) return true;
  if (target.includes("\0") || target.includes("\\")) return true;
  if (target.startsWith("/") || WINDOWS_DRIVE_RE.test(target)) return true;
  const parts = target.split("/");
  return parts.some((part) => part === "..");
}
