export { captureRun, type BreakpointRequest, type CaptureOptions } from './capture.js';
export { connectInspector, type InspectorSession } from './cdp.js';
export {
  assertSandboxEnvironment,
  discoverInspector,
  loopbackAddress,
  RuntimeRefusalError,
  type AddressLookup,
  type DiscoveryOptions,
  type RuntimeRefusalCode,
} from './guard.js';
export { analyzeSource, isSameSource, type SourceSites } from './source.js';
export { outputPath, runCapture } from './cli.js';
