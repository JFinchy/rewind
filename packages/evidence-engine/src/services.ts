/** Comparing the service names that records carry. */

import type { MaskedField } from '@rewind/core-model';

/**
 * The service a record names: `undefined` when it names none, `null` for a
 * hidden name with no fingerprint, which matches nothing, not even itself.
 */
export type ServiceName = string | null | undefined;

export function serviceOf(attributes: readonly MaskedField[]): ServiceName {
  const recorded = attributes.find((a) => a.key === 'service.name' && a.state !== 'absent');
  if (recorded === undefined) return undefined;
  if (recorded.state === 'allowed') return `name:${recorded.display}`;
  return recorded.fingerprint ? `fingerprint:${recorded.fingerprint}` : null;
}

export const same = (name: ServiceName, entry: ServiceName) => name !== null && name === entry;

/** True for a readable name the pack declares. */
export function isDeclared(name: ServiceName, declared: ReadonlySet<string>): boolean {
  return typeof name === 'string' && name.startsWith('name:') && declared.has(name.slice('name:'.length));
}

/**
 * The entry's own service, or, when the pack declares the entry's service and
 * this one as the same app, that one.
 */
export function sameApp(
  name: ServiceName,
  entry: ServiceName,
  declared: ReadonlySet<string>,
): boolean {
  return same(name, entry) || (isDeclared(name, declared) && isDeclared(entry, declared));
}

/** Two names that can be compared, and differ. Anything hidden proves nothing. */
export function differs(name: ServiceName, entry: ServiceName): boolean {
  if (typeof name !== 'string' || typeof entry !== 'string') return false;
  return name.split(':')[0] === entry.split(':')[0] && name !== entry;
}
