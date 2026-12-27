export interface ParsedFileLink {
  startIndex: number;
  endIndex: number;
  text: string;
  path: string;
  line?: number;
  endLine?: number;
  column?: number;
}

export const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "avif",
]);

const MOVIE_EXTENSIONS = new Set(["mp4", "m4v", "mov", "webm"]);

export function isMovieFilePath(path: string): boolean {
  return MOVIE_EXTENSIONS.has(path.split(".").pop()?.toLowerCase() ?? "");
}

export const FILE_EXTENSIONS = new Set([
  // JavaScript/TypeScript
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc",
  // Web
  "html", "htm", "css", "scss", "sass", "less", "svg",
  // Config
  "yaml", "yml", "toml", "xml", "ini", "conf", "cfg", "env", "plist", "xcconfig", "entitlements",
  // Documentation
  "md", "mdx", "txt", "rst", "pdf",
  // Programming languages
  "py", "rb", "rs", "go", "java", "kt", "kts", "swift", "c", "cpp", "cc", "h", "hpp", "m", "mm",
  "cs", "php", "lua", "vim", "sh", "bash", "zsh", "fish", "zig", "dart", "r", "scala", "clj",
  // Framework specific
  "vue", "svelte", "astro", "prisma", "gradle",
  // Data
  "sql", "graphql", "gql", "proto", "csv",
  // Erlang/Elixir
  "ex", "exs", "erl", "hrl",
  // Build/Config
  "lock", "log", "make", "cmake", "dockerfile", "tf", "hcl", "pbxproj", "podspec",
  // Images
  ...IMAGE_EXTENSIONS,
  ...MOVIE_EXTENSIONS,
]);

const SKIP_PATH_SEGMENTS = [
  "node_modules/",
  ".git/",
  "__pycache__/",
  ".next/",
  ".nuxt/",
];

/**
 * Matches absolute (/foo/bar.ts), home (~/foo/bar.ts), and relative (src/foo.ts, ./foo.ts, ../foo.ts)
 * file paths with optional :line, :line:col, #Lline, or #Lline-Lend suffixes.
 */
const FILE_PATH_REGEX =
  /(?:^|[\s'"({\[,;:>`])(((?:~\/|\/|\.\.?\/)?(?:[\w@.-]+\/)*[\w.-]+\.[a-zA-Z0-9]+)(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L?(\d+))?)?)/g;

export function isImageFilePath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase();
  return Boolean(ext && IMAGE_EXTENSIONS.has(ext));
}

export function resolveFilePath(path: string, cwd?: string): string {
  if (!path) return path;
  if (path.startsWith("/") || path.startsWith("~/") || path === "~") return path;
  if (!cwd) return path;
  const base = cwd.endsWith("/") ? cwd.slice(0, -1) : cwd;
  const clean = path.startsWith("./") ? path.slice(2) : path;
  return `${base}/${clean}`;
}

/**
 * Parse a `file://` URI (including optional `#L12`, `#L12-L34`, or `:12:5` line/col suffixes).
 * Returns null if the URI is not a `file://` URI.
 */
export function parseFileUri(uri: string): {
  path: string;
  line?: number;
  endLine?: number;
  column?: number;
} | null {
  if (!uri.toLowerCase().startsWith("file://")) return null;
  let rest = uri.slice("file://".length);
  // Drop the host, which is not part of the path. Codex writes this computer's
  // name there (file://atlas/Users/...), others write localhost or nothing.
  const slash = rest.indexOf("/");
  rest = slash < 0 ? "" : rest.slice(slash);
  let hash = "";
  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    hash = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
  }
  const queryIdx = rest.indexOf("?");
  if (queryIdx >= 0) {
    rest = rest.slice(0, queryIdx);
  }
  let decodedPath = rest;
  try {
    decodedPath = decodeURIComponent(rest);
  } catch {}

  let line: number | undefined;
  let endLine: number | undefined;
  let column: number | undefined;

  const hashMatch = hash.match(/^L?(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    line = parseInt(hashMatch[1], 10);
    if (hashMatch[2]) endLine = parseInt(hashMatch[2], 10);
  } else {
    const colonMatch = decodedPath.match(/:(\d+)(?::(\d+))?$/);
    if (colonMatch) {
      decodedPath = decodedPath.slice(0, colonMatch.index);
      line = parseInt(colonMatch[1], 10);
      if (colonMatch[2]) column = parseInt(colonMatch[2], 10);
    }
  }

  if (!decodedPath) return null;
  return { path: decodedPath, line, endLine, column };
}

export function findFileLinksInLine(lineContent: string): ParsedFileLink[] {
  const links: ParsedFileLink[] = [];
  if (lineContent.length > 2048) return links;

  FILE_PATH_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FILE_PATH_REGEX.exec(lineContent)) !== null) {
    const fullMatch = match[1];
    const filePath = match[2];
    const lineNum = match[3]
      ? parseInt(match[3], 10)
      : match[5]
        ? parseInt(match[5], 10)
        : undefined;
    const colNum = match[4] ? parseInt(match[4], 10) : undefined;
    const endLineNum = match[6] ? parseInt(match[6], 10) : undefined;

    const ext = filePath.split(".").pop()?.toLowerCase();
    if (!ext || !FILE_EXTENSIONS.has(ext)) continue;
    // Require a path separator for single-letter extensions (.c, .h, .m, .r) so
    // ordinary text like "a.m" or "u.r" never triggers a false file link.
    if (ext.length === 1 && !filePath.includes("/")) continue;

    // Avoid matching domain names inside URLs like https://foo.com/bar.ts (already handled by WebLinks)
    const matchStart = lineContent.indexOf(fullMatch, match.index);
    if (matchStart === -1) continue;
    const before = lineContent.slice(Math.max(0, matchStart - 8), matchStart);
    if (/:\/\/$/.test(before)) continue;

    if (SKIP_PATH_SEGMENTS.some((seg) => filePath.includes(seg))) continue;

    links.push({
      startIndex: matchStart,
      endIndex: matchStart + fullMatch.length,
      text: fullMatch,
      path: filePath,
      line: lineNum,
      endLine: endLineNum,
      column: colNum,
    });

    if (links.length >= 16) break;
  }

  return links;
}
