import { renderUnmapped } from '../lib/unmapped.js';
import { escapeHtml, formatDurationMs, shortSha } from '../lib/dom.js';

const boundContainers = new WeakSet();

const MODE_LABELS = {
  architecture: 'Architecture',
  ui_verification: 'UI verification',
  state_machine: 'State machine',
};

const MODE_ORDER = ['architecture', 'ui_verification', 'state_machine'];

const CERTAINTY_BADGE_MAP = {
  Evidenced: 'b-emerald',
  Inferred: 'b-blue',
  "Can't tell": 'b-amber',
};

const KIND_BADGE_MAP = {
  entry: { label: 'ENTRY', cls: 'b-blue' },
  handler: { label: 'ENTRY', cls: 'b-blue' },
  service: { label: 'SERVICE', cls: 'b-violet' },
  branch: { label: 'IF', cls: 'b-amber' },
  branch_arm: { label: 'BRANCH', cls: 'b-amber' },
  call: { label: 'CALL', cls: 'b-violet' },
  flag: { label: 'FLAG', cls: 'b-amber' },
  log: { label: 'LOG', cls: 'b-slate' },
  throw: { label: 'THROW', cls: 'b-red' },
  catch: { label: 'THROW', cls: 'b-red' },
  return: { label: 'RETURN', cls: 'b-emerald' },
  unresolved: { label: 'UNRESOLVED', cls: 'b-amber' },
};

const ARCH_KIND_META = {
  caller: { label: 'CALLER', col: 0, color: '#94a3b8' },
  gateway: { label: 'GATEWAY', col: 1, color: '#60a5fa' },
  ipc_host: { label: 'IPC HOST', col: 1, color: '#a78bfa' },
  service: { label: 'SERVICE', col: 2, color: '#38bdf8' },
  datastore: { label: 'DATASTORE', col: 3, color: '#34d399' },
  external: { label: 'EXTERNAL', col: 3, color: '#fbbf24' },
};

const SAFETY_STATUS_META = {
  verified: { icon: '✓', label: 'Verified', cls: 'b-emerald' },
  proposed: { icon: '⚠', label: 'Proposed', cls: 'b-amber' },
  violated: { icon: '✕', label: 'Violated', cls: 'b-red' },
  "Can't tell": { icon: '?', label: "Can't tell", cls: 'b-slate' },
};

/**
 * Checks whether a screenshotRef is a safe raster data:image URI (excluding SVG).
 * @param {unknown} ref
 * @returns {boolean}
 */
function isSafeDataImageUri(ref) {
  if (typeof ref !== 'string') return false;
  return /^data:image\/(png|jpe?g|webp|gif|avif);/i.test(ref.trim());
}

/**
 * Resolves certainty badge class safely.
 * @param {string | undefined} certainty
 * @returns {string}
 */
function certaintyBadgeClass(certainty) {
  return CERTAINTY_BADGE_MAP[String(certainty ?? '')] ?? 'b-amber';
}

/**
 * Resolves code node kind pill metadata.
 * @param {string | undefined} kind
 * @returns {{ label: string, cls: string }}
 */
function kindMeta(kind) {
  const key = String(kind ?? 'call').toLowerCase();
  return KIND_BADGE_MAP[key] ?? { label: key.toUpperCase(), cls: 'b-slate' };
}

/**
 * Computes deterministic layered SVG coordinates for architecture topology nodes.
 * @param {readonly any[]} nodes
 * @param {readonly any[]} edges
 * @returns {{ width: number, height: number, positions: Map<string, { x: number, y: number, w: number, h: number, cx: number, cy: number }> }}
 */
function layoutArchitectureGraph(nodes, edges) {
  const nodeW = 160;
  const nodeH = 58;
  const colGap = 54;
  const rowGap = 32;
  const padX = 24;
  const padY = 44;

  const colBuckets = new Map();
  const nodeIds = new Set(nodes.map((n) => n.id));
  const inDegree = new Map(nodes.map((n) => [n.id, 0]));
  const adj = new Map(nodes.map((n) => [n.id, []]));

  for (const edge of edges) {
    if (
      !nodeIds.has(edge.fromNodeId) ||
      !nodeIds.has(edge.toNodeId) ||
      edge.fromNodeId === edge.toNodeId
    ) {
      continue;
    }
    inDegree.set(edge.toNodeId, (inDegree.get(edge.toNodeId) ?? 0) + 1);
    adj.get(edge.fromNodeId)?.push(edge.toNodeId);
  }

  // Kahn's topological layering capped at nodes.length so cyclic graphs fall back to ARCH_KIND_META col
  const remainingInDegree = new Map(inDegree);
  const topoDepth = new Map();
  const queue = [];
  for (const n of nodes) {
    if ((remainingInDegree.get(n.id) ?? 0) === 0) {
      topoDepth.set(n.id, 0);
      queue.push(n.id);
    }
  }
  let head = 0;
  const maxDepth = nodes.length;
  while (head < queue.length && head < maxDepth) {
    const id = queue[head++];
    const d = topoDepth.get(id) ?? 0;
    for (const nextId of adj.get(id) ?? []) {
      const nextDepth = Math.min(maxDepth, d + 1);
      if ((topoDepth.get(nextId) ?? -1) < nextDepth) {
        topoDepth.set(nextId, nextDepth);
      }
      const rem = (remainingInDegree.get(nextId) ?? 0) - 1;
      remainingInDegree.set(nextId, rem);
      if (rem === 0) {
        queue.push(nextId);
      }
    }
  }

  for (const node of nodes) {
    const hintCol = ARCH_KIND_META[node.kind]?.col ?? 2;
    const col = topoDepth.has(node.id) ? Math.max(hintCol, Math.min(4, topoDepth.get(node.id))) : hintCol;
    if (!colBuckets.has(col)) colBuckets.set(col, []);
    colBuckets.get(col).push(node);
  }

  const sortedCols = Array.from(colBuckets.keys()).sort((a, b) => a - b);
  const maxRows = sortedCols.reduce((acc, c) => Math.max(acc, colBuckets.get(c).length), 1);
  const totalCols = Math.max(1, sortedCols.length);
  const width = Math.max(580, padX * 2 + totalCols * nodeW + (totalCols - 1) * colGap);
  const height = Math.max(250, padY * 2 + maxRows * nodeH + (maxRows - 1) * rowGap);

  const positions = new Map();
  sortedCols.forEach((colKey, colIdx) => {
    const bucket = colBuckets.get(colKey);
    const colHeight = bucket.length * nodeH + (bucket.length - 1) * rowGap;
    const startY = Math.round((height - colHeight) / 2);
    const x = padX + colIdx * (nodeW + colGap);

    bucket.forEach((node, rowIdx) => {
      const y = startY + rowIdx * (nodeH + rowGap);
      positions.set(node.id, {
        x,
        y,
        w: nodeW,
        h: nodeH,
        cx: x + nodeW / 2,
        cy: y + nodeH / 2,
      });
    });
  });

  return { width, height, positions };
}

/**
 * Computes deterministic SVG coordinates for state machine nodes.
 * @param {readonly string[]} states
 * @param {string} initialState
 * @param {readonly any[]} transitions
 * @returns {{ width: number, height: number, positions: Map<string, { x: number, y: number, w: number, h: number, cx: number, cy: number }> }}
 */
function layoutStateMachine(states, initialState, transitions) {
  const ordered = [];
  const seen = new Set();
  if (initialState && states.includes(initialState)) {
    ordered.push(initialState);
    seen.add(initialState);
  }
  // BFS from initial state for natural reading order
  const queue = [...ordered];
  let qi = 0;
  while (qi < queue.length) {
    const cur = queue[qi++];
    for (const tr of transitions) {
      if (tr.fromState === cur && !seen.has(tr.toState) && states.includes(tr.toState)) {
        seen.add(tr.toState);
        ordered.push(tr.toState);
        queue.push(tr.toState);
      }
    }
  }
  for (const st of states) {
    if (!seen.has(st)) {
      seen.add(st);
      ordered.push(st);
    }
  }

  const nodeW = 148;
  const nodeH = 48;
  const cols = Math.min(4, Math.max(1, ordered.length));
  const rows = Math.max(1, Math.ceil(ordered.length / cols));
  const gapX = 52;
  const gapY = 70;
  const padX = 56;
  const padY = 72;

  const width = Math.max(600, padX * 2 + cols * nodeW + (cols - 1) * gapX);
  const height = Math.max(230, padY * 2 + rows * nodeH + (rows - 1) * gapY);

  const positions = new Map();
  ordered.forEach((stateName, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    const x = padX + c * (nodeW + gapX);
    const y = padY + r * (nodeH + gapY);
    positions.set(stateName, {
      x,
      y,
      w: nodeW,
      h: nodeH,
      cx: x + nodeW / 2,
      cy: y + nodeH / 2,
    });
  });

  return { width, height, positions };
}

/**
 * Renders the Architecture topology canvas inside .stage-right.
 * @param {any} visualStage
 * @param {any} activeStep
 * @param {Map<string, number>} nodeStepIndex
 * @returns {string}
 */
function renderArchitectureMode(visualStage, activeStep, nodeStepIndex) {
  const nodes = Array.isArray(visualStage.architecture?.nodes) ? visualStage.architecture.nodes : [];
  const edges = Array.isArray(visualStage.architecture?.edges) ? visualStage.architecture.edges : [];
  const activeNodes = new Set(activeStep?.activeArchitectureNodeIds ?? []);
  const activeEdges = new Set(activeStep?.activeArchitectureEdgeIds ?? []);

  if (nodes.length === 0) {
    return `
      <div class="stage-canvas-head">
        <span class="stage-pill-dark">ARCHITECTURE · TOPOLOGY</span>
      </div>
      <div class="stage-svg-wrap">
        <div class="empty-state" style="color:#94a3b8;">No architecture nodes recorded for this visual stage.</div>
      </div>
    `;
  }

  const { width, height, positions } = layoutArchitectureGraph(nodes, edges);

  const edgeCounts = new Map();
  const edgesHtml = edges
    .map((edge) => {
      const from = positions.get(edge.fromNodeId);
      const to = positions.get(edge.toNodeId);
      if (!from || !to) return '';

      const pairKey = [edge.fromNodeId, edge.toNodeId].sort().join('->');
      const seenCount = edgeCounts.get(pairKey) ?? 0;
      edgeCounts.set(pairKey, seenCount + 1);

      const isActive = activeEdges.has(edge.id);
      const stroke = isActive ? '#3b82f6' : '#475569';
      const marker = isActive ? 'url(#arch-arr-active)' : 'url(#arch-arr-idle)';

      let pathD = '';
      let midX = 0;
      let midY = 0;

      if (edge.fromNodeId === edge.toNodeId) {
        const loopH = 26 + seenCount * 16;
        const spread = 10 + seenCount * 6;
        const sx = from.cx - 18;
        const sy = from.y;
        const ex = from.cx + 18;
        pathD = `M ${sx} ${sy} C ${sx - spread} ${sy - loopH}, ${ex + spread} ${sy - loopH}, ${ex} ${sy}`;
        midX = from.cx;
        midY = sy - (20 + seenCount * 14);
      } else {
        let x1 = from.cx;
        let y1 = from.cy;
        let x2 = to.cx;
        let y2 = to.cy;

        if (from.cx < to.cx - 10) {
          x1 = from.x + from.w;
          x2 = to.x;
        } else if (from.cx > to.cx + 10) {
          x1 = from.x;
          x2 = to.x + to.w;
        } else if (from.cy < to.cy) {
          y1 = from.y + from.h;
          y2 = to.y;
        } else {
          y1 = from.y;
          y2 = to.y + to.h;
        }

        const magnitude = Math.ceil(seenCount / 2) * 26;
        const curveOffset = seenCount === 0 ? 0 : (seenCount % 2 === 1 ? -magnitude : magnitude);
        const isVertical = Math.abs(from.cx - to.cx) <= 10;
        midX = (x1 + x2) / 2 + (isVertical ? curveOffset : 0);
        midY = (y1 + y2) / 2 + (isVertical ? 0 : curveOffset);
        pathD =
          curveOffset === 0
            ? `M ${x1} ${y1} L ${x2} ${y2}`
            : `M ${x1} ${y1} Q ${midX} ${midY} ${x2} ${y2}`;
      }

      return `
        <g>
          <path
            d="${pathD}"
            fill="none"
            stroke="${stroke}"
            stroke-width="${isActive ? 2.4 : 1.6}"
            class="${isActive ? 'edge-active' : ''}"
            marker-end="${marker}"
          />
          ${
            edge.label
              ? `<text x="${Math.round(midX)}" y="${Math.round(midY - 6)}" text-anchor="middle" fill="${isActive ? '#93c5fd' : '#94a3b8'}" font-size="9.5" font-family="JetBrains Mono, monospace">${escapeHtml(edge.label)}</text>`
              : ''
          }
        </g>
      `;
    })
    .join('');

  const nodesHtml = nodes
    .map((node) => {
      const pos = positions.get(node.id);
      if (!pos) return '';
      const isActive = activeNodes.has(node.id);
      const kindInfo = ARCH_KIND_META[node.kind] ?? { label: String(node.kind || 'NODE').toUpperCase(), color: '#94a3b8' };
      const fill = isActive ? '#172554' : '#131a25';
      const stroke = isActive ? '#3b82f6' : '#334155';
      const jumpStep = nodeStepIndex.get(node.id);
      const interactiveAttrs =
        typeof jumpStep === 'number'
          ? `class="stage-svg-node" tabindex="0" role="button" data-action="select-stage-step" data-step-number="${escapeHtml(String(jumpStep))}" aria-label="Jump to step ${escapeHtml(String(jumpStep))} for ${escapeHtml(node.label)}"`
          : '';

      return `
        <g ${interactiveAttrs} filter="${isActive ? 'url(#arch-glow)' : 'none'}">
          <rect x="${pos.x}" y="${pos.y}" width="${pos.w}" height="${pos.h}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="${isActive ? 2.2 : 1.5}" />
          <text x="${pos.cx}" y="${pos.y + 22}" text-anchor="middle" fill="#f8fafc" font-size="11.5" font-weight="600">${escapeHtml(node.label)}</text>
          <text x="${pos.cx}" y="${pos.y + 39}" text-anchor="middle" fill="${isActive ? '#93c5fd' : kindInfo.color}" font-size="9.5" font-family="JetBrains Mono, monospace">${escapeHtml(node.sublabel || kindInfo.label)}</text>
        </g>
      `;
    })
    .join('');

  const presentKinds = Array.from(new Set(nodes.map((n) => n.kind)));
  const legendHtml = presentKinds
    .map((k) => {
      const meta = ARCH_KIND_META[k] ?? { label: String(k).toUpperCase(), color: '#94a3b8' };
      return `<span class="stage-legend-item"><span class="stage-legend-dot" style="background:${meta.color};"></span>${escapeHtml(meta.label)}</span>`;
    })
    .join('');

  return `
    <div class="stage-canvas-head">
      <span class="stage-pill-dark">ARCHITECTURE · LIVE CODE-LINKED GRAPH</span>
      <span class="stage-pill-dark tabular">Step ${escapeHtml(String(activeStep?.stepNumber ?? 1))} · ${escapeHtml(String(activeNodes.size))} active nodes</span>
    </div>
    <div class="stage-svg-wrap">
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" role="img" aria-label="Architecture topology graph">
        <defs>
          <marker id="arch-arr-active" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
            <path d="M0,0 L8,4 L0,8 Z" fill="#3b82f6" />
          </marker>
          <marker id="arch-arr-idle" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
            <path d="M0,0 L8,4 L0,8 Z" fill="#475569" />
          </marker>
          <filter id="arch-glow" x="-20%" y="-20%" width="140%" height="140%">
            <feDropShadow dx="0" dy="0" stdDeviation="4" flood-color="#3b82f6" flood-opacity="0.55" />
          </filter>
        </defs>
        ${edgesHtml}
        ${nodesHtml}
      </svg>
    </div>
    <div class="stage-legend">
      ${legendHtml}
      <span class="stage-legend-item"><span class="stage-legend-line"></span>Active step edge</span>
    </div>
  `;
}

/**
 * Formats a Web Vital numeric value safely with tabular units.
 * @param {number | undefined} val
 * @param {'ms' | 'cls'} unit
 * @returns {string}
 */
function formatVital(val, unit) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  if (unit === 'cls') return val.toFixed(3);
  return `${Math.round(val)} ms`;
}

/**
 * Renders the UI Verification canvas inside .stage-right.
 * @param {any} visualStage
 * @param {any} activeStep
 * @param {any} activeCase
 * @param {Map<string, number>} frameToStepNumber
 * @returns {string}
 */
function renderUiVerificationMode(visualStage, activeStep, activeCase, frameToStepNumber, stageFrameId) {
  const frames = Array.isArray(visualStage.uiFrames) ? visualStage.uiFrames : [];
  const bindings = activeCase?.stepFrameBindings && typeof activeCase.stepFrameBindings === 'object'
    ? activeCase.stepFrameBindings
    : null;

  const binding =
    (activeStep?.executionStepId && bindings?.[activeStep.executionStepId]) ||
    (activeStep?.stepNumber != null && bindings?.[String(activeStep.stepNumber)]) ||
    null;

  const previewFrame = stageFrameId
    ? (frames.find((f) => f.frameId === stageFrameId) ?? null)
    : null;
  const targetFrameId = previewFrame?.frameId || activeStep?.uiFrameId || binding?.frameId || frames[0]?.frameId;
  const activeFrame = frames.find((f) => f.frameId === targetFrameId) ?? frames[0] ?? null;

  const isPreviewUnbound = Boolean(previewFrame && !frameToStepNumber.has(previewFrame.frameId));
  const isDirectBoundary = binding
    ? binding.bindingKind === 'direct_ui_boundary'
    : Boolean(activeStep?.uiFrameId);

  const bindingBadgeHtml = !activeFrame
    ? '<span class="badge b-slate">No UI frame bound</span>'
    : isPreviewUnbound
      ? '<span class="badge b-blue">Unbound filmstrip preview · in-flight frame</span>'
      : isDirectBoundary
        ? '<span class="badge b-emerald">Direct UI boundary frame</span>'
        : '<span class="badge b-amber">Server step · sharing active UI frame</span>';

  const vitals = activeFrame?.webVitals ?? {};
  const vitalsStripHtml = `
    <div class="vitals-strip">
      <div class="vital-pill">
        <span class="vital-k">LCP</span>
        <span class="vital-v tabular">${escapeHtml(formatVital(vitals.lcpMs, 'ms'))}</span>
      </div>
      <div class="vital-pill">
        <span class="vital-k">INP</span>
        <span class="vital-v tabular">${escapeHtml(formatVital(vitals.inpMs, 'ms'))}</span>
      </div>
      <div class="vital-pill">
        <span class="vital-k">CLS</span>
        <span class="vital-v tabular">${escapeHtml(formatVital(vitals.cls, 'cls'))}</span>
      </div>
      <div class="vital-pill">
        <span class="vital-k">TTFB</span>
        <span class="vital-v tabular">${escapeHtml(formatVital(vitals.ttfbMs, 'ms'))}</span>
      </div>
    </div>
  `;

  let previewBodyHtml = '';
  if (!activeFrame) {
    previewBodyHtml = `
      <div class="empty-state">No UI verification frames captured for this execution stage.</div>
    `;
  } else if (isSafeDataImageUri(activeFrame.screenshotRef)) {
    previewBodyHtml = `
      <div style="display:flex; flex-direction:column; gap:10px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <strong style="font-size:13px;">${escapeHtml(activeFrame.label)}</strong>
          <span class="badge b-blue tabular">+${escapeHtml(String(Math.round(activeFrame.timestampOffsetMs ?? 0)))} ms</span>
        </div>
        <img
          src="${escapeHtml(activeFrame.screenshotRef)}"
          alt="${escapeHtml(activeFrame.label)}"
          style="width:100%; max-height:220px; object-fit:contain; border-radius:6px; border:1px solid #e2e8f0; background:#f8fafc;"
        />
      </div>
    `;
  } else {
    const viewportLabel = activeFrame.viewport
      ? `${activeFrame.viewport.width}×${activeFrame.viewport.height}`
      : 'responsive';
    previewBodyHtml = `
      <div style="display:flex; flex-direction:column; gap:10px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <strong style="font-size:13.5px; color:#0f172a;">${escapeHtml(activeFrame.label)}</strong>
          <span class="badge b-blue tabular">+${escapeHtml(String(Math.round(activeFrame.timestampOffsetMs ?? 0)))} ms · ${escapeHtml(viewportLabel)}</span>
        </div>
        <div class="wireframe-box">
          <div class="wireframe-bar"></div>
          <div class="wireframe-grid">
            <div class="wireframe-card">
              <div class="wireframe-line short"></div>
              <div class="wireframe-line"></div>
            </div>
            <div class="wireframe-card">
              <div class="wireframe-line short"></div>
              <div class="wireframe-line"></div>
            </div>
          </div>
          <div style="font-size:11.5px; color:#334155;">${escapeHtml(isPreviewUnbound ? `${activeFrame.label} (previewing unbound UI capture frame)` : (activeStep?.caption ?? ''))}</div>
        </div>
        ${
          activeFrame.screenshotRef
            ? `<div style="display:flex; align-items:center; gap:6px;"><span class="badge b-slate mono">${escapeHtml(
                activeFrame.screenshotRef.startsWith('data:image/svg+xml')
                  ? 'Wireframe: vector SVG preview'
                  : `Frame asset: ${activeFrame.screenshotRef}`
              )}</span></div>`
            : ''
        }
      </div>
    `;
  }

  const filmstripHtml =
    frames.length > 0
      ? `
        <div class="filmstrip">
          <div class="filmstrip-title">
            <span>UI VERIFICATION FILMSTRIP (${escapeHtml(String(frames.length))} FRAMES)</span>
            <span>Click frame to scrub</span>
          </div>
          <div class="filmstrip-bars">
            ${frames
              .map((frame) => {
                const isActive = activeFrame?.frameId === frame.frameId;
                const jumpStep = frameToStepNumber.get(frame.frameId);
                const actionAttrs = typeof jumpStep === 'number'
                  ? `data-action="select-stage-step" data-step-number="${escapeHtml(String(jumpStep))}"`
                  : `data-action="preview-stage-frame" data-frame-id="${escapeHtml(frame.frameId)}"`;
                return `
                  <button
                    type="button"
                    class="vital-chip ${isActive ? 'active' : ''}"
                    ${actionAttrs}
                  >
                    <span class="vital-k tabular">+${escapeHtml(String(Math.round(frame.timestampOffsetMs ?? 0)))} ms</span>
                    <span class="vital-v truncate" style="display:block;">${escapeHtml(frame.label)}</span>
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>
      `
      : '';

  return `
    <div class="stage-canvas-head">
      <span class="stage-pill-dark">UI VERIFICATION · SYNCED PREVIEW</span>
      ${bindingBadgeHtml}
    </div>
    <div class="stage-svg-wrap" style="padding:18px; flex-direction:column; gap:14px;">
      <div class="browser-frame">
        <div class="browser-chrome">
          <div class="traffic-dots" aria-hidden="true">
            <span style="background:#ef4444;"></span>
            <span style="background:#f59e0b;"></span>
            <span style="background:#22c55e;"></span>
          </div>
          <div class="browser-url truncate">${escapeHtml(activeFrame?.label ?? 'UI Verification Frame')}</div>
          <span class="badge b-slate tabular">${escapeHtml(activeFrame?.frameId ?? '—')}</span>
        </div>
        <div class="browser-body">${previewBodyHtml}</div>
      </div>
      ${vitalsStripHtml}
    </div>
    ${filmstripHtml}
  `;
}

/**
 * Renders the State Machine & Safety Properties canvas inside .stage-right.
 * @param {any} visualStage
 * @param {any} activeStep
 * @returns {string}
 */
function renderStateMachineMode(visualStage, activeStep) {
  const sm = visualStage.stateMachine ?? { initialState: '', states: [], transitions: [] };
  const states = Array.isArray(sm.states) ? sm.states : [];
  const transitions = Array.isArray(sm.transitions) ? sm.transitions : [];
  const safetyProps = Array.isArray(visualStage.safetyProperties) ? visualStage.safetyProperties : [];

  const activeState = activeStep?.activeState ?? null;
  const activeTransitionId = activeStep?.transitionId ?? null;

  let diagramHtml = '<div class="empty-state" style="color:#94a3b8;">No state machine model available for this case.</div>';
  if (states.length > 0) {
    const { width, height, positions } = layoutStateMachine(states, sm.initialState, transitions);
    const pairCount = new Map();

    const transitionsHtml = transitions
      .map((tr) => {
        const from = positions.get(tr.fromState);
        const to = positions.get(tr.toState);
        if (!from || !to) return '';

        const isActive = activeTransitionId === tr.id;
        const stroke = isActive ? '#34d399' : '#475569';
        const marker = isActive ? 'url(#fsm-arr-active)' : 'url(#fsm-arr-idle)';
        const labelColor = isActive ? '#6ee7b7' : '#94a3b8';

        const key = `${tr.fromState}->${tr.toState}`;
        const idx = pairCount.get(key) ?? 0;
        pairCount.set(key, idx + 1);

        let pathD = '';
        let lx = 0;
        let ly = 0;

        if (tr.fromState === tr.toState) {
          const sx = from.cx - 18;
          const sy = from.y;
          const ex = from.cx + 18;
          const loopH = 36 + idx * 18;
          const spread = 10 + idx * 6;
          pathD = `M ${sx} ${sy} C ${sx - spread} ${sy - loopH}, ${ex + spread} ${sy - loopH}, ${ex} ${sy}`;
          lx = from.cx;
          ly = sy - (28 + idx * 16);
        } else {
          let x1 = from.cx;
          let y1 = from.cy;
          let x2 = to.cx;
          let y2 = to.cy;

          if (Math.abs(from.y - to.y) < 12) {
            if (from.cx < to.cx) {
              x1 = from.x + from.w;
              x2 = to.x;
            } else {
              x1 = from.x;
              x2 = to.x + to.w;
            }
          } else if (from.y < to.y) {
            y1 = from.y + from.h;
            y2 = to.y;
          } else {
            y1 = from.y;
            y2 = to.y + to.h;
          }

          const isVertical = Math.abs(from.y - to.y) >= 12 && Math.abs(from.cx - to.cx) < 12;
          const isReverse = from.cy > to.cy + 12 || (Math.abs(from.y - to.y) < 12 && from.cx > to.cx);
          const mag = Math.ceil(idx / 2) * 28;
          const arc = idx === 0 ? (isReverse ? -28 : 0) : (idx % 2 === 1 ? -mag : mag);
          lx = (x1 + x2) / 2 + (isVertical ? arc : 0);
          ly = (y1 + y2) / 2 + (isVertical ? 0 : arc);
          pathD = arc === 0 ? `M ${x1} ${y1} L ${x2} ${y2}` : `M ${x1} ${y1} Q ${lx} ${ly} ${x2} ${y2}`;
        }

        const labelText = tr.guard ? `${tr.event} [${tr.guard}]` : tr.event;
        return `
          <g>
            <path
              d="${pathD}"
              fill="none"
              stroke="${stroke}"
              stroke-width="${isActive ? 2.4 : 1.6}"
              class="${isActive ? 'edge-active' : ''}"
              marker-end="${marker}"
            />
            <text x="${Math.round(lx)}" y="${Math.round(ly - 6)}" text-anchor="middle" fill="${labelColor}" font-size="9.5" font-family="JetBrains Mono, monospace">${escapeHtml(labelText)}</text>
          </g>
        `;
      })
      .join('');

    const initPos = positions.get(sm.initialState);
    const initialMarkerHtml = initPos
      ? `
        <g>
          <circle cx="${Math.max(14, initPos.x - 28)}" cy="${initPos.cy}" r="5" fill="#34d399" />
          <line x1="${Math.max(19, initPos.x - 23)}" y1="${initPos.cy}" x2="${initPos.x}" y2="${initPos.cy}" stroke="#34d399" stroke-width="1.8" marker-end="url(#fsm-arr-active)" />
        </g>
      `
      : '';

    const statesHtml = states
      .map((stateName) => {
        const pos = positions.get(stateName);
        if (!pos) return '';
        const isActive = activeState === stateName;
        const isInitial = sm.initialState === stateName;
        const fill = isActive ? '#064e3b' : '#131a25';
        const stroke = isActive ? '#10b981' : isInitial ? '#3b82f6' : '#334155';
        return `
          <g filter="${isActive ? 'url(#fsm-glow)' : 'none'}">
            <rect x="${pos.x}" y="${pos.y}" width="${pos.w}" height="${pos.h}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="${isActive ? 2.2 : 1.6}" />
            <text x="${pos.cx}" y="${pos.cy + 4}" text-anchor="middle" fill="${isActive ? '#ecfdf5' : '#f8fafc'}" font-size="11.5" font-weight="600">${escapeHtml(stateName)}</text>
          </g>
        `;
      })
      .join('');

    diagramHtml = `
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" role="img" aria-label="State machine transition diagram">
        <defs>
          <marker id="fsm-arr-active" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
            <path d="M0,0 L7,3.5 L0,7 Z" fill="#34d399" />
          </marker>
          <marker id="fsm-arr-idle" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
            <path d="M0,0 L7,3.5 L0,7 Z" fill="#64748b" />
          </marker>
          <filter id="fsm-glow" x="-20%" y="-20%" width="140%" height="140%">
            <feDropShadow dx="0" dy="0" stdDeviation="4" flood-color="#10b981" flood-opacity="0.55" />
          </filter>
        </defs>
        ${initialMarkerHtml}
        ${transitionsHtml}
        ${statesHtml}
      </svg>
    `;
  }

  const safetyHtml =
    safetyProps.length > 0
      ? safetyProps
          .map((sp) => {
            const meta = SAFETY_STATUS_META[sp.status] ?? SAFETY_STATUS_META["Can't tell"];
            const refsCount = Array.isArray(sp.evidenceRefs) ? sp.evidenceRefs.length : 0;
            const relatedSteps = Array.isArray(sp.relatedStepNumbers) ? sp.relatedStepNumbers : [];
            const isHighlighted = Boolean(
              activeStep && relatedSteps.includes(activeStep.stepNumber)
            );
            return `
              <div class="safety-callout-item ${isHighlighted ? 'active' : ''}">
                <div class="safety-head">
                  <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
                    <span class="badge ${meta.cls}">${escapeHtml(meta.icon)} ${escapeHtml(meta.label)}</span>
                    <span class="stage-pill-dark tabular">${escapeHtml(String(refsCount))} evidence ${refsCount === 1 ? 'ref' : 'refs'}</span>
                  </div>
                  <div style="display:flex; gap:5px; flex-wrap:wrap;">
                    ${relatedSteps
                      .map(
                        (num) => `
                          <button
                            type="button"
                            class="stage-jump-btn tabular"
                            data-action="select-stage-step"
                            data-step-number="${escapeHtml(String(num))}"
                          >
                            Step ${escapeHtml(String(num))}
                          </button>
                        `
                      )
                      .join('')}
                  </div>
                </div>
                <div class="safety-text">${escapeHtml(sp.statement)}</div>
              </div>
            `;
          })
          .join('')
      : '<div style="font-size:12px; color:#94a3b8;">No safety properties attached to this stage.</div>';

  return `
    <div class="stage-canvas-head">
      <span class="stage-pill-dark">STATE MACHINE · GUARD INVARIANTS</span>
      <span class="stage-pill-dark tabular">${activeState ? `State: ${escapeHtml(activeState)}` : `Step ${escapeHtml(String(activeStep?.stepNumber ?? 1))}`}</span>
    </div>
    <div class="stage-svg-wrap" style="min-height:220px;">
      ${diagramHtml}
    </div>
    <div class="safety-box safety-callout">
      <div class="safety-head">
        <span class="safety-label">SAFETY PROPERTIES (${escapeHtml(String(safetyProps.length))})</span>
        <span class="stage-pill-dark">Click step pill to scrub</span>
      </div>
      <div class="safety-callout-list">${safetyHtml}</div>
    </div>
  `;
}

/**
 * Attaches delegated listeners to the Visual Stage container once.
 * @param {HTMLElement} container
 * @param {{
 *   onSelectStepNumber: (stepNumber: number) => void,
 *   onPreviewFrame?: (frameId: string) => void,
 *   onSetMode: (mode: string) => void,
 *   onTogglePlay: () => void,
 *   onStepDelta: (delta: number) => void,
 *   onJumpToStepThrough: (executionStepId: string) => void
 * }} callbacks
 */
export function initStageView(container, callbacks) {
  if (boundContainers.has(container)) return;
  boundContainers.add(container);

  container.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!target) return;
    if (target instanceof HTMLButtonElement && target.disabled) return;

    const action = target.getAttribute('data-action');
    if (action === 'select-stage-step') {
      const raw = target.getAttribute('data-step-number');
      const num = raw ? Number(raw) : NaN;
      if (Number.isInteger(num) && num >= 1) callbacks.onSelectStepNumber(num);
    } else if (action === 'preview-stage-frame') {
      const frameId = target.getAttribute('data-frame-id');
      if (frameId) callbacks.onPreviewFrame?.(frameId);
    } else if (action === 'set-stage-mode') {
      const mode = target.getAttribute('data-mode');
      if (mode) callbacks.onSetMode(mode);
    } else if (action === 'toggle-play') {
      callbacks.onTogglePlay();
    } else if (action === 'step-delta') {
      const delta = Number(target.getAttribute('data-delta'));
      if (Number.isFinite(delta) && delta !== 0) callbacks.onStepDelta(delta);
    } else if (action === 'jump-step-through') {
      const execStepId = target.getAttribute('data-execution-step-id');
      if (execStepId) callbacks.onJumpToStepThrough(execStepId);
    }
  });

  container.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const node = event.target instanceof Element ? event.target.closest('g[data-action="select-stage-step"]') : null;
    if (!node) return;
    event.preventDefault();
    event.stopPropagation();
    const num = Number(node.getAttribute('data-step-number'));
    if (Number.isInteger(num) && num >= 1) callbacks.onSelectStepNumber(num);
  });
}

/**
 * Renders the Synchronized Visual Stage lens into the target container.
 * @param {HTMLElement} container
 * @param {any} activeCase
 * @param {{
 *   stageStepNumber: number,
 *   stageMode: string,
 *   stagePlaying: boolean,
 *   stageFrameId?: string | null
 * }} uiState
 */
export function renderStageView(container, activeCase, uiState) {
  if (renderUnmapped(container, activeCase)) return;
  const visualStage = activeCase?.visualStage;
  if (!activeCase || !visualStage) {
    container.innerHTML = '<div class="empty-state">No synchronized Visual Stage model available for this case.</div>';
    return;
  }

  const steps = Array.isArray(visualStage.steps) ? visualStage.steps : [];
  if (steps.length === 0) {
    container.innerHTML = '<div class="empty-state">Visual Stage contains zero execution steps.</div>';
    return;
  }

  const execStepById = new Map(
    (activeCase.stepModel?.steps ?? []).map((s) => [s.stepId, s])
  );
  const entryPoint = (activeCase.codeMap?.entryPoints ?? []).find(
    (ep) => ep.id === visualStage.entryPointId
  );
  const entrySymbol = entryPoint?.symbol ?? entryPoint?.label ?? visualStage.entryPointId ?? activeCase.title;

  const availableModes = Array.isArray(visualStage.availableModes) && visualStage.availableModes.length > 0
    ? visualStage.availableModes
    : MODE_ORDER;
  const activeMode = availableModes.includes(uiState.stageMode)
    ? uiState.stageMode
    : availableModes[0];

  const activeIdx = Math.max(
    0,
    steps.findIndex((s) => s.stepNumber === uiState.stageStepNumber)
  );
  const activeStep = steps[activeIdx] ?? steps[0];

  const modeButtonsHtml = MODE_ORDER.map((mode) => {
    const enabled = availableModes.includes(mode);
    const isActive = activeMode === mode;
    return `
      <button
        type="button"
        class="seg-btn ${isActive ? 'active' : ''}"
        data-action="set-stage-mode"
        data-mode="${escapeHtml(mode)}"
        aria-pressed="${isActive ? 'true' : 'false'}"
        ${enabled ? '' : 'disabled aria-disabled="true"'}
      >
        ${escapeHtml(MODE_LABELS[mode] ?? mode)}
      </button>
    `;
  }).join('');

  const cardsHtml = steps
    .map((st) => {
      const execStep = execStepById.get(st.executionStepId);
      const isActive = st.stepNumber === activeStep.stepNumber;
      const isErr = isActive && (execStep?.kind === 'throw' || execStep?.kind === 'catch');
      const km = kindMeta(execStep?.kind);
      const certCls = certaintyBadgeClass(execStep?.certainty);
      const certText = execStep?.certainty ?? "Can't tell";
      const symbolText = execStep?.symbol ?? st.caption ?? st.executionStepId;
      const locText = execStep?.location
        ? `${execStep.location.file}:${execStep.location.line}`
        : st.executionStepId;

      return `
        <article class="step-card ${isActive ? (isErr ? 'error-active expanded' : 'active expanded') : ''}">
          <button
            type="button"
            class="step-card-head"
            data-action="select-stage-step"
            data-step-number="${escapeHtml(String(st.stepNumber))}"
            aria-expanded="${isActive ? 'true' : 'false'}"
          >
            <span style="display:flex; align-items:center; gap:9px; min-width:0; text-align:left;">
              <span class="step-num tabular">${escapeHtml(String(st.stepNumber))}</span>
              <span style="min-width:0;">
                <span class="step-title truncate" style="display:block;">${escapeHtml(symbolText)}</span>
                <span class="step-file truncate" style="display:block;">${escapeHtml(locText)}</span>
              </span>
            </span>
            <span style="display:flex; align-items:center; gap:5px; flex-shrink:0;">
              <span class="badge ${km.cls}">${escapeHtml(km.label)}</span>
              <span class="badge ${certCls}">${escapeHtml(certText)}</span>
            </span>
          </button>
          <div class="step-card-body">
            <div style="padding:10px 12px; font-size:12px; color:var(--text-secondary);">
              <div style="color:var(--text); font-weight:500;">${escapeHtml(st.caption)}</div>
              ${
                execStep?.certaintyReason
                  ? `<div style="margin-top:4px; font-size:11px;">${escapeHtml(execStep.certaintyReason)}</div>`
                  : ''
              }
              ${
                typeof execStep?.durationMs === 'number'
                  ? `<div class="mono tabular" style="margin-top:4px; font-size:10.5px; color:var(--text-muted);">Duration: ${escapeHtml(formatDurationMs(execStep.durationMs))}</div>`
                  : ''
              }
            </div>
            <div class="step-card-foot">
              <span class="mono truncate">commit ${escapeHtml(shortSha(visualStage.commitSha))}</span>
              <button
                type="button"
                class="link-btn"
                data-action="jump-step-through"
                data-execution-step-id="${escapeHtml(st.executionStepId)}"
              >
                Open in Step-Through →
              </button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  // Index architecture nodes & UI frames back to first activating step for interactive canvas jumps
  const nodeStepIndex = new Map();
  const frameToStepNumber = new Map();
  for (const st of steps) {
    for (const nid of st.activeArchitectureNodeIds ?? []) {
      if (!nodeStepIndex.has(nid)) nodeStepIndex.set(nid, st.stepNumber);
    }
    if (st.uiFrameId && !frameToStepNumber.has(st.uiFrameId)) {
      frameToStepNumber.set(st.uiFrameId, st.stepNumber);
    }
  }
  if (activeCase.stepFrameBindings && typeof activeCase.stepFrameBindings === 'object') {
    for (const st of steps) {
      const b = activeCase.stepFrameBindings[st.executionStepId] ?? activeCase.stepFrameBindings[String(st.stepNumber)];
      if (b?.frameId && !frameToStepNumber.has(b.frameId)) {
        frameToStepNumber.set(b.frameId, st.stepNumber);
      }
    }
  }

  let canvasHtml = '';
  if (activeMode === 'architecture') {
    canvasHtml = renderArchitectureMode(visualStage, activeStep, nodeStepIndex);
  } else if (activeMode === 'ui_verification') {
    canvasHtml = renderUiVerificationMode(
      visualStage,
      activeStep,
      activeCase,
      frameToStepNumber,
      uiState.stageFrameId
    );
  } else {
    canvasHtml = renderStateMachineMode(visualStage, activeStep);
  }

  const progressPct = steps.length <= 1 ? 100 : (activeIdx / (steps.length - 1)) * 100;
  const scrubDotsHtml = steps
    .map((st, idx) => {
      const cls = idx < activeIdx ? 'done' : idx === activeIdx ? 'active' : '';
      return `
        <button
          type="button"
          class="scrub-dot ${cls}"
          data-action="select-stage-step"
          data-step-number="${escapeHtml(String(st.stepNumber))}"
          title="Step ${escapeHtml(String(st.stepNumber))}: ${escapeHtml(st.caption)}"
          aria-label="Jump to step ${escapeHtml(String(st.stepNumber))}: ${escapeHtml(st.caption)}"
        ></button>
      `;
    })
    .join('');

  const playIconSvg = uiState.stagePlaying
    ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>'
    : '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';

  container.innerHTML = `
    <div class="subbar">
      <div>
        <div class="subbar-title">
          <span class="mono">${escapeHtml(entrySymbol)}</span>
          <span class="badge b-slate tabular">${escapeHtml(String(steps.length))} ${steps.length === 1 ? 'step' : 'steps'}</span>
        </div>
        <div class="subbar-meta">${escapeHtml(activeCase.branchLabel || 'main')}@${escapeHtml(shortSha(visualStage.commitSha || activeCase.commitSha))} · Deterministic map</div>
      </div>

      <div class="subbar-actions">
        <div class="seg" role="group" aria-label="Visual Stage mode">
          ${modeButtonsHtml}
        </div>
        <button
          type="button"
          class="btn btn-sm btn-primary"
          data-action="jump-step-through"
          data-execution-step-id="${escapeHtml(activeStep.executionStepId)}"
        >
          Open in Step-Through
        </button>
      </div>
    </div>

    <div class="stage-workspace">
      <div class="stage-left">${cardsHtml}</div>
      <div class="stage-right stage-scroll">${canvasHtml}</div>
    </div>

    <div class="scrubber-bar">
      <button
        type="button"
        class="play-btn"
        data-action="toggle-play"
        aria-pressed="${uiState.stagePlaying ? 'true' : 'false'}"
        aria-label="${uiState.stagePlaying ? 'Pause walkthrough' : 'Play walkthrough'}"
        title="Play / Pause walkthrough (Space)"
      >
        ${playIconSvg}
      </button>
      <button
        type="button"
        class="scrub-nav-btn"
        data-action="step-delta"
        data-delta="-1"
        aria-label="Previous step"
        title="Previous step (←)"
        ${steps.length <= 1 ? 'disabled' : ''}
      >
        ‹
      </button>
      <button
        type="button"
        class="scrub-nav-btn"
        data-action="step-delta"
        data-delta="1"
        aria-label="Next step"
        title="Next step (→)"
        ${steps.length <= 1 ? 'disabled' : ''}
      >
        ›
      </button>

      <div class="scrub-track-wrap">
        <div class="scrub-track">
          <div class="scrub-rail"></div>
          <div class="scrub-fill" style="width:${progressPct.toFixed(2)}%;"></div>
          <div class="scrub-dots">${scrubDotsHtml}</div>
        </div>
        <div class="scrub-caption">${escapeHtml(activeStep.caption)}</div>
      </div>

      <div class="scrub-counter tabular">${escapeHtml(String(activeIdx + 1))} / ${escapeHtml(String(steps.length))}</div>
    </div>
  `;
}
