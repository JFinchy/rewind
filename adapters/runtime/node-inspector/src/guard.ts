/**
 * What may be attached to: a loopback inspector of a process that declares
 * itself a mock sandbox. Everything else is refused, before the target is
 * asked to do anything.
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { InspectorSession } from './cdp.js';

export type RuntimeRefusalCode =
  | 'NOT_LOOPBACK'
  | 'REDIRECT'
  | 'NOT_AN_INSPECTOR'
  | 'NOT_SANDBOX'
  | 'PRODUCTION_LIKE'
  | 'FOREIGN_PAUSE'
  | 'BAD_REQUEST';

export class RuntimeRefusalError extends Error {
  readonly code: RuntimeRefusalCode;

  constructor(code: RuntimeRefusalCode, message: string) {
    super(message);
    this.name = 'RuntimeRefusalError';
    this.code = code;
  }
}

export type AddressLookup = (hostname: string) => Promise<readonly string[]>;

const systemLookup: AddressLookup = async (hostname) =>
  (await lookup(hostname, { all: true })).map((a) => a.address);

function isLoopbackAddress(address: string): boolean {
  return (isIP(address) === 4 && address.startsWith('127.')) || address === '::1';
}

/**
 * The loopback address to connect to. Only a loopback literal or `localhost` is
 * taken, and every address `localhost` resolves to must be loopback. The answer
 * is an address, so the name is not resolved a second time.
 */
export async function loopbackAddress(
  hostname: string,
  resolve: AddressLookup = systemLookup,
): Promise<string> {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const addresses =
    isIP(bare) !== 0 ? [bare] : bare === 'localhost' ? await resolve(bare) : [];
  const [first] = addresses;
  if (first === undefined || !addresses.every(isLoopbackAddress)) {
    throw new RuntimeRefusalError('NOT_LOOPBACK', 'Only a loopback inspector can be attached to');
  }
  return first;
}

const bracketed = (address: string) => (address.includes(':') ? `[${address}]` : address);

export interface DiscoveryOptions {
  readonly lookup?: AddressLookup;
  readonly fetchImpl?: typeof fetch;
}

/** The websocket of the one process listening at `inspectorUrl`. */
export async function discoverInspector(
  inspectorUrl: string,
  options: DiscoveryOptions = {},
): Promise<string> {
  let url: URL;
  try {
    url = new URL(inspectorUrl);
  } catch {
    throw new RuntimeRefusalError('BAD_REQUEST', 'The inspector address is not a URL');
  }
  if (url.protocol !== 'http:' || url.port === '' || url.username !== '' || url.password !== '') {
    throw new RuntimeRefusalError(
      'BAD_REQUEST',
      'Give the inspector as http://127.0.0.1:<port>, with no credentials',
    );
  }
  const address = await loopbackAddress(url.hostname, options.lookup);
  const response = await (options.fetchImpl ?? fetch)(
    `http://${bracketed(address)}:${url.port}/json/list`,
    { redirect: 'manual', signal: AbortSignal.timeout(5000) },
  );
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw new RuntimeRefusalError('REDIRECT', 'The inspector answered with a redirect');
  }
  const targets: unknown = response.ok ? await response.json().catch(() => undefined) : undefined;
  // Several targets name no process, so none is chosen.
  const [target] = Array.isArray(targets) && targets.length === 1 ? (targets as unknown[]) : [];
  const { type, webSocketDebuggerUrl } = (target ?? {}) as Record<string, unknown>;
  if (type !== 'node' || typeof webSocketDebuggerUrl !== 'string') {
    throw new RuntimeRefusalError('NOT_AN_INSPECTOR', 'Not exactly one process to inspect there');
  }
  const socket = new URL(webSocketDebuggerUrl);
  if (socket.protocol !== 'ws:' || socket.port !== url.port) {
    throw new RuntimeRefusalError('NOT_LOOPBACK', 'The inspector points somewhere else');
  }
  await loopbackAddress(socket.hostname, options.lookup);
  return `ws://${bracketed(address)}:${url.port}${socket.pathname}`;
}

/**
 * Variables a hosting platform sets in what it runs. Exact names, so that a
 * developer's own credentials and settings for a platform are not taken for it.
 */
const HOSTED_MARKERS = `
  KUBERNETES_SERVICE_HOST KUBERNETES_SERVICE_PORT
  AWS_LAMBDA_FUNCTION_NAME AWS_LAMBDA_RUNTIME_API LAMBDA_TASK_ROOT AWS_EXECUTION_ENV
  ECS_CONTAINER_METADATA_URI ECS_CONTAINER_METADATA_URI_V4
  FLY_APP_NAME FLY_MACHINE_ID FLY_ALLOC_ID FLY_REGION
  VERCEL VERCEL_ENV VERCEL_REGION VERCEL_URL VERCEL_DEPLOYMENT_ID NOW_REGION
  K_SERVICE K_REVISION K_CONFIGURATION FUNCTION_TARGET FUNCTION_NAME FUNCTION_SIGNATURE_TYPE
  GAE_ENV GAE_SERVICE GAE_VERSION GAE_INSTANCE
  WEBSITE_SITE_NAME WEBSITE_INSTANCE_ID WEBSITE_HOSTNAME
  CONTAINER_APP_NAME CONTAINER_APP_REVISION CONTAINER_APP_JOB_NAME
  DYNO HEROKU_APP_NAME HEROKU_DYNO_ID
  RENDER RENDER_SERVICE_ID RENDER_INSTANCE_ID RENDER_EXTERNAL_HOSTNAME
  RAILWAY_ENVIRONMENT RAILWAY_ENVIRONMENT_NAME RAILWAY_SERVICE_ID RAILWAY_REPLICA_ID
  NETLIFY CF_PAGES NOMAD_ALLOC_ID NOMAD_JOB_NAME
`.trim().split(/\s+/);

const HOSTED_MARKER = new RegExp(`^(${HOSTED_MARKERS.join('|')})$`, 'i');

const ENVIRONMENT_NAME = /(^|_)(ENV|ENVIRONMENT|STAGE)$/i;

/**
 * Lists the sandbox marker, hosted markers and variables naming an environment.
 * A hosted marker is decided by its name, so its value is not read.
 */
const ENVIRONMENT_EXPRESSION =
  'JSON.stringify(Object.keys(process.env)' +
  `.filter((k) => ${String(ENVIRONMENT_NAME)}.test(k) || ${String(HOSTED_MARKER)}.test(k) || /^REWIND_SANDBOX$/.test(k))` +
  `.map((k) => [k, ${String(HOSTED_MARKER)}.test(k) ? '' : process.env[k]]))`;

const SAFE_ENVIRONMENTS = new Set(['', 'development', 'dev', 'test', 'testing', 'local', 'sandbox', 'sandbox_mock']);

/** Judge the variables read from the target. Values are never repeated back. */
export function assertSandboxEnvironment(entries: ReadonlyArray<readonly [string, string]>): void {
  if (!entries.some(([k, v]) => k === 'REWIND_SANDBOX' && v === 'sandbox_mock')) {
    throw new RuntimeRefusalError(
      'NOT_SANDBOX',
      'The process does not declare itself a mock sandbox: start it with REWIND_SANDBOX=sandbox_mock',
    );
  }
  for (const [key, value] of entries) {
    if (key === 'REWIND_SANDBOX') continue;
    if (HOSTED_MARKER.test(key) || !SAFE_ENVIRONMENTS.has(value.trim().toLowerCase())) {
      throw new RuntimeRefusalError(
        'PRODUCTION_LIKE',
        `The process looks deployed: ${key} is not a local or test environment`,
      );
    }
  }
}

/**
 * Ask the process what it is. The expression is fixed, and the runtime is told
 * to abort it on any side effect.
 */
export async function assertSandboxProcess(session: InspectorSession): Promise<void> {
  const answer = (await session.send('Runtime.evaluate', {
    expression: ENVIRONMENT_EXPRESSION,
    throwOnSideEffect: true,
    returnByValue: true,
  })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
  const value = answer.exceptionDetails === undefined ? answer.result?.value : undefined;
  if (typeof value !== 'string') {
    throw new RuntimeRefusalError('NOT_SANDBOX', 'The process environment could not be read');
  }
  assertSandboxEnvironment(JSON.parse(value) as [string, string][]);
}
