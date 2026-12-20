/** Options controlling canonical JSON serialization formatting. */
export interface CanonicalJsonOptions {
  readonly pretty?: boolean;
}

/** Compare two strings using UTF-16 code-unit order. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/** Return true when `value` is a plain dictionary object (`{}` or `Object.create(null)`). */
function isPlainObject(value: object): value is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Recursively serialize `value` into deterministic JSON with UTF-16 sorted keys. */
function serializeValue(
  value: unknown,
  ancestors: Set<object>,
  pretty: boolean,
  depth: number,
  path: string,
): string {
  if (value === null) {
    return 'null';
  }

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number': {
      if (!Number.isFinite(value)) {
        throw new Error(
          `Cannot canonicalize non-finite number (${String(value)}) at ${path}`,
        );
      }
      return JSON.stringify(value);
    }
    case 'undefined':
      throw new Error(`Cannot canonicalize undefined value at ${path}`);
    case 'bigint':
      throw new Error(`Cannot canonicalize bigint value at ${path}`);
    case 'function':
      throw new Error(`Cannot canonicalize function value at ${path}`);
    case 'symbol':
      throw new Error(`Cannot canonicalize symbol value at ${path}`);
    case 'object':
      break;
  }

  if (ancestors.has(value)) {
    throw new Error(`Cannot canonicalize circular reference at ${path}`);
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return '[]';
      }
      const items: string[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const element: unknown = value[i];
        items.push(
          serializeValue(element, ancestors, pretty, depth + 1, `${path}[${i}]`),
        );
      }
      if (!pretty) {
        return `[${items.join(',')}]`;
      }
      const childIndent = '  '.repeat(depth + 1);
      const closeIndent = '  '.repeat(depth);
      return `[\n${items.map((item) => `${childIndent}${item}`).join(',\n')}\n${closeIndent}]`;
    }

    if (!isPlainObject(value)) {
      throw new Error(`Cannot canonicalize non-plain object at ${path}`);
    }

    const keys = Object.keys(value).sort(compareCodeUnits);
    const entries: string[] = [];
    const childIndent = pretty ? '  '.repeat(depth + 1) : '';
    const separator = pretty ? ': ' : ':';

    for (const key of keys) {
      const propValue: unknown = value[key];
      if (propValue === undefined) {
        continue;
      }
      const serializedKey = JSON.stringify(key);
      const serializedVal = serializeValue(
        propValue,
        ancestors,
        pretty,
        depth + 1,
        `${path}.${key}`,
      );
      entries.push(`${childIndent}${serializedKey}${separator}${serializedVal}`);
    }

    if (entries.length === 0) {
      return '{}';
    }
    if (!pretty) {
      return `{${entries.join(',')}}`;
    }
    const closeIndent = '  '.repeat(depth);
    return `{\n${entries.join(',\n')}\n${closeIndent}}`;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Deterministically serialize any JSON-compatible data structure with recursively
 * sorted object keys (UTF-16 code-unit order) and omitted `undefined` properties.
 */
export function canonicalizeJson(
  value: unknown,
  options?: CanonicalJsonOptions,
): string {
  const pretty = options?.pretty ?? false;
  return serializeValue(value, new Set<object>(), pretty, 0, '$');
}
