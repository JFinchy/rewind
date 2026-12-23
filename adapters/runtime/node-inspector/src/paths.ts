/** Where a path really is, whatever links or letter case it was spelled with. */

import fs from 'node:fs';
import path from 'node:path';

/** The on-disk spelling of `p`, as far down as it exists. */
export function canonical(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(canonical(parent), path.basename(resolved));
  }
}

/** `file` relative to `root`, or undefined when it is not below it. */
export function relativeWithin(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  const outside =
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative);
  return outside ? undefined : relative;
}

/** True when `target` is `dir` or below it, judged by what is on disk. */
export function isInside(dir: string, target: string): boolean {
  const root = canonical(dir);
  let current = canonical(target);
  if (relativeWithin(root, current) !== undefined) return true;
  const identity = (p: string) => {
    try {
      const { dev, ino } = fs.statSync(p);
      return `${String(dev)}:${String(ino)}`;
    } catch {
      return undefined;
    }
  };
  const wanted = identity(root);
  for (;;) {
    if (wanted !== undefined && identity(current) === wanted) return true;
    const parent = path.dirname(current);
    if (parent === current) return current === root;
    current = parent;
  }
}
