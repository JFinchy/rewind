import path from 'node:path';

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;
const JS_TO_TS_EXT_RE = /\.(?:js|jsx|mjs|cjs)$/;

interface ParsedTsConfig {
  readonly baseUrlDir: string;
  readonly hasBaseUrl: boolean;
  readonly paths: ReadonlyMap<string, readonly string[]>;
}

function compareUtf16(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * Strip `//` and `/* *\/` comments from JSONC text while preserving string
 * literals (important for path patterns like `"@\/*"`).
 */
function stripCommentsOutsideStrings(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? '';
    const next = raw[i + 1] ?? '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      } else if (ch === '\n') {
        out += '\n';
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }

    out += ch;
  }

  return out;
}

/** Strip trailing commas before `}` or `]` outside JSON string literals. */
function stripTrailingCommasOutsideStrings(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] ?? '')) {
        j += 1;
      }
      const nextNonWs = text[j];
      if (nextNonWs === '}' || nextNonWs === ']') {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

/** Parse JSONC (`tsconfig.json`) safely, returning `null` if malformed. */
export function parseTsConfigJson(raw: string): Record<string, unknown> | null {
  try {
    const withoutComments = stripCommentsOutsideStrings(raw);
    const cleaned = stripTrailingCommasOutsideStrings(withoutComments);
    const parsed: unknown = JSON.parse(cleaned);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizePosixRel(p: string): string {
  const normalized = path.posix.normalize(p.split('\\').join('/'));
  if (normalized === '.') {
    return '';
  }
  return normalized.replace(/^\/+/, '').replace(/^\.\//, '');
}

function probeCandidateFile(
  candidate: string,
  fileSet: ReadonlySet<string>,
): string | null {
  const norm = normalizePosixRel(candidate);
  if (norm.length === 0 || norm.startsWith('..')) {
    return null;
  }

  if (fileSet.has(norm)) {
    return norm;
  }

  if (JS_TO_TS_EXT_RE.test(norm)) {
    const stem = norm.replace(JS_TO_TS_EXT_RE, '');
    for (const ext of TS_EXTENSIONS) {
      const candidatePath = `${stem}${ext}`;
      if (fileSet.has(candidatePath)) {
        return candidatePath;
      }
    }
  }

  for (const ext of TS_EXTENSIONS) {
    const candidatePath = `${norm}${ext}`;
    if (fileSet.has(candidatePath)) {
      return candidatePath;
    }
  }

  for (const ext of TS_EXTENSIONS) {
    const candidatePath = `${norm}/index${ext}`;
    if (fileSet.has(candidatePath)) {
      return candidatePath;
    }
  }

  return null;
}

function parseTsConfigAt(
  tsconfigPath: string,
  fileSet: ReadonlySet<string>,
  readFile: (relPath: string) => string,
  visited: Set<string>,
): ParsedTsConfig | null {
  if (visited.has(tsconfigPath) || !fileSet.has(tsconfigPath)) {
    return null;
  }
  visited.add(tsconfigPath);

  const json = parseTsConfigJson(readFile(tsconfigPath));
  if (json === null) {
    return null;
  }

  const configDir = path.posix.dirname(tsconfigPath);
  const resolvedDir = configDir === '.' ? '' : configDir;

  let baseUrlDir = resolvedDir;
  let hasBaseUrl = false;
  const pathsMap = new Map<string, readonly string[]>();

  const extendsVal = json['extends'];
  if (typeof extendsVal === 'string' && extendsVal.startsWith('.')) {
    const rawParentConfigPath = normalizePosixRel(
      path.posix.join(resolvedDir, extendsVal),
    );
    const parentConfigPath = fileSet.has(rawParentConfigPath)
      ? rawParentConfigPath
      : fileSet.has(`${rawParentConfigPath}.json`)
        ? `${rawParentConfigPath}.json`
        : rawParentConfigPath;
    const parent = parseTsConfigAt(parentConfigPath, fileSet, readFile, visited);
    if (parent !== null) {
      baseUrlDir = parent.baseUrlDir;
      hasBaseUrl = parent.hasBaseUrl;
      for (const [k, v] of parent.paths.entries()) {
        pathsMap.set(k, v);
      }
    }
  }

  const compilerOptions = json['compilerOptions'];
  if (
    typeof compilerOptions === 'object' &&
    compilerOptions !== null &&
    !Array.isArray(compilerOptions)
  ) {
    const opts = compilerOptions as Record<string, unknown>;
    const baseUrl = opts['baseUrl'];
    if (typeof baseUrl === 'string') {
      baseUrlDir = normalizePosixRel(path.posix.join(resolvedDir, baseUrl));
      hasBaseUrl = true;
    }

    const rawPaths = opts['paths'];
    if (
      typeof rawPaths === 'object' &&
      rawPaths !== null &&
      !Array.isArray(rawPaths)
    ) {
      const entries = Object.entries(rawPaths as Record<string, unknown>).sort(
        ([a], [b]) => compareUtf16(a, b),
      );
      for (const [pattern, targetVal] of entries) {
        if (!Array.isArray(targetVal)) {
          continue;
        }
        const targets = targetVal.filter(
          (item): item is string => typeof item === 'string',
        );
        if (targets.length > 0) {
          pathsMap.set(pattern, targets);
        }
      }
    }
  }

  return { baseUrlDir, hasBaseUrl, paths: pathsMap };
}

/** Deterministic intra-repo TypeScript import specifier resolver. */
export interface ImportResolver {
  resolve(fromFile: string, specifier: string): string | null;
}

/**
 * Create an intra-repo import resolver using `files` and `tsconfig.json`
 * `baseUrl` / `paths` configuration. Returns `null` for external modules.
 */
export function createImportResolver(
  files: readonly string[],
  readFile: (relPath: string) => string,
): ImportResolver {
  const fileSet = new Set<string>(files);
  const configCache = new Map<string, ParsedTsConfig | null>();

  const getNearestConfig = (fromFile: string): ParsedTsConfig | null => {
    let dir = path.posix.dirname(fromFile);
    while (true) {
      const candidate = dir === '.' ? 'tsconfig.json' : `${dir}/tsconfig.json`;
      if (fileSet.has(candidate)) {
        if (!configCache.has(candidate)) {
          configCache.set(
            candidate,
            parseTsConfigAt(candidate, fileSet, readFile, new Set<string>()),
          );
        }
        const parsed = configCache.get(candidate) ?? null;
        if (parsed !== null) {
          return parsed;
        }
      }
      if (dir === '.' || dir === '') {
        break;
      }
      dir = path.posix.dirname(dir);
    }
    return null;
  };

  return {
    resolve(fromFile: string, specifier: string): string | null {
      if (specifier.length === 0 || specifier.startsWith('node:')) {
        return null;
      }

      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const fromDir = path.posix.dirname(fromFile);
        const joined =
          fromDir === '.'
            ? specifier
            : path.posix.join(fromDir, specifier);
        return probeCandidateFile(joined, fileSet);
      }

      const config = getNearestConfig(fromFile);
      if (config === null) {
        return null;
      }

      const patterns = [...config.paths.keys()].sort((a, b) => {
        const aStar = a.indexOf('*');
        const bStar = b.indexOf('*');
        const aPrefixLen = aStar === -1 ? a.length : aStar;
        const bPrefixLen = bStar === -1 ? b.length : bStar;
        if (aPrefixLen !== bPrefixLen) {
          return bPrefixLen - aPrefixLen;
        }
        return compareUtf16(a, b);
      });

      for (const pattern of patterns) {
        const targets = config.paths.get(pattern);
        if (targets === undefined) {
          continue;
        }
        const starIdx = pattern.indexOf('*');
        if (starIdx === -1) {
          if (specifier !== pattern) {
            continue;
          }
          for (const target of targets) {
            const joined = path.posix.join(config.baseUrlDir, target);
            const hit = probeCandidateFile(joined, fileSet);
            if (hit !== null) {
              return hit;
            }
          }
          continue;
        }

        const prefix = pattern.slice(0, starIdx);
        const suffix = pattern.slice(starIdx + 1);
        if (
          specifier.length >= prefix.length + suffix.length &&
          specifier.startsWith(prefix) &&
          specifier.endsWith(suffix)
        ) {
          const matched = specifier.slice(
            prefix.length,
            specifier.length - suffix.length,
          );
          for (const target of targets) {
            const substituted = target.replace('*', matched);
            const joined = path.posix.join(config.baseUrlDir, substituted);
            const hit = probeCandidateFile(joined, fileSet);
            if (hit !== null) {
              return hit;
            }
          }
        }
      }

      if (config.hasBaseUrl && !specifier.startsWith('/')) {
        const joined = path.posix.join(config.baseUrlDir, specifier);
        const hit = probeCandidateFile(joined, fileSet);
        if (hit !== null) {
          return hit;
        }
      }

      return null;
    },
  };
}
