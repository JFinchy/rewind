import { renderUnmapped } from '../lib/unmapped.js';
import { escapeHtml, shortSha } from '../lib/dom.js';

const boundContainers = new WeakSet();

const TIER_META = {
  changed_path: {
    label: 'Changed path',
    badgeCls: 'b-violet',
    color: '#7c3aed',
    y: 34,
  },
  edited_logic: {
    label: 'Edited logic',
    badgeCls: 'b-amber',
    color: '#d97706',
    y: 80,
  },
  outside_path: {
    label: 'Outside path',
    badgeCls: 'b-slate',
    color: '#64748b',
    y: 126,
  },
};

/**
 * Formats an ISO date string into a concise human date (e.g. "Oct 21").
 * @param {string | undefined} iso
 * @returns {string}
 */
function formatShortDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * Computes deterministic 0-LLM-token digest summary directly from HistoryLedger entries.
 * @param {any} ledger
 * @returns {{ total: number, changed: number, edited: number, outside: number, highlights: string[] }}
 */
function computeDeterministicDigest(ledger) {
  const entries = Array.isArray(ledger?.entries) ? ledger.entries : [];
  const counts = ledger?.tierCounts ?? {
    changedPath: entries.filter((e) => e.tier === 'changed_path').length,
    editedLogic: entries.filter((e) => e.tier === 'edited_logic').length,
    outsidePath: entries.filter((e) => e.tier === 'outside_path').length,
  };

  const recentRelevant = entries
    .filter((e) => e.tier === 'changed_path' || e.tier === 'edited_logic')
    .slice(0, 3)
    .map((e) => {
      const ref = e.prNumber ? `PR #${e.prNumber}` : shortSha(e.commitSha);
      return `${ref} (${e.title})`;
    });

  return {
    total: entries.length,
    changed: counts.changedPath ?? 0,
    edited: counts.editedLogic ?? 0,
    outside: counts.outsidePath ?? 0,
    highlights: recentRelevant,
  };
}

/**
 * Builds chronological x-coordinates for commit nodes on the 880px SVG canvas.
 * @param {readonly any[]} visibleEntries
 * @returns {Array<{ entry: any, cx: number, y: number, color: string, label: string }>}
 */
function layoutSwimlaneNodes(visibleEntries) {
  const chronological = [...visibleEntries].sort((a, b) => {
    const ta = Date.parse(a.authorDateIso ?? '');
    const tb = Date.parse(b.authorDateIso ?? '');
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return 0;
  });

  const leftPad = 56;
  const rightPad = 735;
  const count = chronological.length;

  return chronological.map((entry, idx) => {
    const meta = TIER_META[entry.tier] ?? TIER_META.outside_path;
    const ratio = count <= 1 ? 0.5 : idx / (count - 1);
    const cx = Math.round(leftPad + ratio * (rightPad - leftPad));
    const label = entry.prNumber ? `#${entry.prNumber}` : shortSha(entry.commitSha, 6);
    return {
      entry,
      cx,
      y: meta.y,
      color: meta.color,
      label,
    };
  });
}

/**
 * Attaches delegated listeners to the History container once.
 * @param {HTMLElement} container
 * @param {{
 *   onSelectCommit: (sha: string) => void,
 *   onToggleOutside: (checked: boolean) => void,
 *   onToggleDigest: () => void,
 *   onJumpStep: (stepId: string) => void
 * }} callbacks
 */
export function initHistoryView(container, callbacks) {
  if (boundContainers.has(container)) return;
  boundContainers.add(container);

  container.addEventListener('click', (event) => {
    const el = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!el) return;
    const action = el.getAttribute('data-action');
    if (action === 'select-commit') {
      const sha = el.getAttribute('data-commit-sha');
      if (sha) callbacks.onSelectCommit(sha);
    } else if (action === 'toggle-digest') {
      callbacks.onToggleDigest();
    } else if (action === 'jump-step-id') {
      const stepId = el.getAttribute('data-step-id');
      if (stepId) callbacks.onJumpStep(stepId);
    }
  });

  container.addEventListener('change', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === 'chk-outside') {
      callbacks.onToggleOutside(target.checked);
    }
  });

  container.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const node = event.target instanceof Element ? event.target.closest('[data-action="select-commit"]') : null;
    if (!node) return;
    event.preventDefault();
    const sha = node.getAttribute('data-commit-sha');
    if (sha) callbacks.onSelectCommit(sha);
  });
}

/**
 * Renders the History & Living Docs lens into the target section.
 * @param {HTMLElement} container
 * @param {{
 *   activeCase: any,
 *   selectedCommitSha: string | null,
 *   showOutsideCommits: boolean,
 *   showDigest: boolean
 * }} state
 */
export function renderHistoryView(container, state) {
  if (renderUnmapped(container, state.activeCase)) return;
  const { activeCase } = state;
  const ledger = activeCase?.historyLedger;
  if (!activeCase || !ledger) {
    container.innerHTML = '<div class="empty-state">No git history ledger available for this case.</div>';
    return;
  }

  const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
  const counts = ledger.tierCounts ?? {
    changedPath: entries.filter((e) => e.tier === 'changed_path').length,
    editedLogic: entries.filter((e) => e.tier === 'edited_logic').length,
    outsidePath: entries.filter((e) => e.tier === 'outside_path').length,
  };
  const totalCommits = (counts.changedPath ?? 0) + (counts.editedLogic ?? 0) + (counts.outsidePath ?? 0);

  const visibleEntries = state.showOutsideCommits
    ? entries
    : entries.filter((e) => e.tier !== 'outside_path');

  const selected =
    visibleEntries.find((e) => e.commitSha === state.selectedCommitSha) ??
    entries.find((e) => e.commitSha === state.selectedCommitSha) ??
    visibleEntries[0] ??
    entries[0] ??
    null;

  const entryPoint = (activeCase.codeMap?.entryPoints ?? []).find(
    (e) => e.id === ledger.entryPointId
  );
  const entrySymbol = entryPoint?.symbol ?? ledger.entryPointId;
  const digest = computeDeterministicDigest(ledger);

  const nodes = layoutSwimlaneNodes(visibleEntries);
  const svgNodesHtml = nodes
    .map((n, idx) => {
      const isSelected = selected?.commitSha === n.entry.commitSha;
      const showText = n.entry.tier !== 'outside_path' || isSelected;
      const labelY = idx % 2 === 0 ? n.y - 12 : n.y + 18;
      const ariaLabel = `${n.entry.prNumber ? `PR #${n.entry.prNumber} ` : ''}${shortSha(n.entry.commitSha)} ${n.entry.title}`;

      return `
        <g
          class="commit-node"
          tabindex="0"
          role="button"
          aria-label="${escapeHtml(ariaLabel)}"
          data-action="select-commit"
          data-commit-sha="${escapeHtml(n.entry.commitSha)}"
        >
          <circle class="focus-ring" cx="${n.cx}" cy="${n.y}" r="13" fill="transparent" />
          ${isSelected ? `<circle cx="${n.cx}" cy="${n.y}" r="11" fill="none" stroke="#2563eb" stroke-width="2" />` : ''}
          <circle class="node-dot" cx="${n.cx}" cy="${n.y}" r="6" fill="${n.color}" stroke="#ffffff" stroke-width="2" />
          ${showText ? `<text x="${n.cx}" y="${labelY}" text-anchor="middle" fill="#3f3f46" font-size="9.5" font-family="JetBrains Mono, monospace">${escapeHtml(n.label)}</text>` : ''}
        </g>
      `;
    })
    .join('');

  const stepByNodeId = new Map(
    (activeCase.stepModel?.steps ?? []).map((s) => [s.nodeId, s])
  );

  const selectedTierMeta = selected
    ? TIER_META[selected.tier] ?? TIER_META.outside_path
    : TIER_META.outside_path;

  const touchedNodeIds = Array.isArray(selected?.touchedNodeIds) ? selected.touchedNodeIds : [];
  const touchedFiles = Array.isArray(selected?.touchedFiles) ? selected.touchedFiles : [];

  const touchedNodesHtml =
    touchedNodeIds.length > 0
      ? touchedNodeIds
          .map((nodeId) => {
            const matchedStep = stepByNodeId.get(nodeId);
            if (matchedStep) {
              return `
                <li>
                  <button type="button" class="btn btn-sm" data-action="jump-step-id" data-step-id="${escapeHtml(matchedStep.stepId)}">
                    <span class="mono">${escapeHtml(matchedStep.symbol)}</span>
                    <span class="file-ref">→ Step-Through</span>
                  </button>
                </li>
              `;
            }
            return `<li>${escapeHtml(nodeId)}</li>`;
          })
          .join('')
      : '<li>No execution-path AST nodes modified directly.</li>';

  const touchedFilesHtml =
    touchedFiles.length > 0
      ? touchedFiles.map((f) => `<li>${escapeHtml(f)}</li>`).join('')
      : '<li>No touched files recorded.</li>';

  container.innerHTML = `
    <div class="subbar">
      <div>
        <div class="subbar-title">
          <span>History of <span class="mono">${escapeHtml(entrySymbol)}</span></span>
          <span class="badge b-emerald">Living Doc · Zero drift (git-derived)</span>
        </div>
        <div class="subbar-meta">${escapeHtml(ledger.appId)} · head ${escapeHtml(shortSha(ledger.headCommitSha))}</div>
      </div>

      <div class="subbar-actions">
        <button
          type="button"
          class="btn btn-sm"
          data-action="toggle-digest"
          aria-expanded="${state.showDigest ? 'true' : 'false'}"
        >
          Weekly Digest
        </button>
        <label style="font-size:11.5px; color:var(--text-secondary); display:inline-flex; align-items:center; gap:5px; cursor:pointer;">
          <input type="checkbox" id="chk-outside" ${state.showOutsideCommits ? 'checked' : ''} />
          Show commits outside path
        </label>
      </div>
    </div>

    <div class="history-scroll">
      ${
        state.showDigest
          ? `
            <div class="digest-card">
              <div class="info-title" style="color:var(--blue);">
                <span>DETERMINISTIC WEEKLY DIGEST</span>
                <span class="badge b-emerald">0 LLM tokens</span>
              </div>
              <div style="font-size:12.5px;">
                <strong>${escapeHtml(String(digest.total))} commits analyzed:</strong>
                <span class="tabular">${escapeHtml(String(digest.changed))} path-shape change(s)</span> ·
                <span class="tabular">${escapeHtml(String(digest.edited))} logic edit(s)</span> ·
                <span class="tabular">${escapeHtml(String(digest.outside))} outside path</span>.
                ${digest.highlights.length > 0 ? `<div class="mono" style="font-size:11px; margin-top:5px; color:var(--text-secondary);">Recent path commits: ${digest.highlights.map((h) => escapeHtml(h)).join(' · ')}</div>` : ''}
              </div>
            </div>
          `
          : ''
      }

      <div class="stats-row">
        <div class="stat-card">
          <div class="stat-num">${escapeHtml(String(totalCommits))}</div>
          <div class="stat-lbl">Total commits analyzed</div>
        </div>
        <div class="stat-card">
          <div class="stat-num" style="color:var(--violet);">${escapeHtml(String(counts.changedPath ?? 0))}</div>
          <div class="stat-lbl">Changed path shape</div>
        </div>
        <div class="stat-card">
          <div class="stat-num" style="color:var(--amber);">${escapeHtml(String(counts.editedLogic ?? 0))}</div>
          <div class="stat-lbl">Edited logic inside path</div>
        </div>
        <div class="stat-card">
          <div class="stat-num" style="color:var(--slate);">${escapeHtml(String(counts.outsidePath ?? 0))}</div>
          <div class="stat-lbl">Outside path</div>
        </div>
      </div>

      <div class="swimlane-card">
        <div class="swimlane-head">
          <div class="mono" style="font-size:11px; color:var(--text-secondary);">
            SELECTED COMMIT:
            ${
              selected
                ? `<span class="badge ${selectedTierMeta.badgeCls}">${escapeHtml(formatShortDate(selected.authorDateIso))} · ${escapeHtml(shortSha(selected.commitSha))}</span>`
                : '<span class="badge b-slate">None</span>'
            }
          </div>
          <div class="swimlane-legend">
            <span><span class="legend-dot" style="background:var(--violet);"></span>Changed path</span>
            <span><span class="legend-dot" style="background:var(--amber);"></span>Edited logic</span>
            <span><span class="legend-dot" style="background:var(--slate);"></span>Outside path</span>
          </div>
        </div>

        <svg class="swimlane-svg" viewBox="0 0 880 164" role="img" aria-label="Three-tier commit history swimlane">
          <rect x="24" y="12" width="832" height="44" rx="4" fill="#fafafe" stroke="#e2e2dd" />
          <rect x="24" y="58" width="832" height="44" rx="4" fill="#fffdf7" stroke="#e2e2dd" />
          <rect x="24" y="104" width="832" height="44" rx="4" fill="#f8fafc" stroke="#e2e2dd" />

          <text x="846" y="37" text-anchor="end" fill="#7c3aed" font-size="9" font-weight="700" font-family="JetBrains Mono, monospace">CHANGED PATH</text>
          <text x="846" y="83" text-anchor="end" fill="#d97706" font-size="9" font-weight="700" font-family="JetBrains Mono, monospace">EDITED LOGIC</text>
          <text x="846" y="129" text-anchor="end" fill="#64748b" font-size="9" font-weight="700" font-family="JetBrains Mono, monospace">OUTSIDE PATH</text>

          <line x1="762" y1="10" x2="762" y2="150" stroke="#18181b" stroke-dasharray="3 3" />
          <text x="758" y="160" text-anchor="end" fill="#18181b" font-size="9.5" font-family="JetBrains Mono, monospace">HEAD · ${escapeHtml(shortSha(ledger.headCommitSha))}</text>

          ${svgNodesHtml}
        </svg>
      </div>

      ${
        selected
          ? `
            <div class="history-detail-grid">
              <div class="history-detail-col">
                <div class="info-title">
                  <span>PATH TOPOLOGY SUMMARY</span>
                  <span class="badge ${selectedTierMeta.badgeCls}">${escapeHtml(selectedTierMeta.label)}</span>
                </div>
                <div class="delta-grid">
                  <div class="delta-chip"><span>+branches</span><span class="tabular">+${escapeHtml(String(selected.addedBranches ?? 0))}</span></div>
                  <div class="delta-chip"><span>-branches</span><span class="tabular">-${escapeHtml(String(selected.removedBranches ?? 0))}</span></div>
                  <div class="delta-chip"><span>+edges</span><span class="tabular">+${escapeHtml(String(selected.addedBoundaryEdges ?? 0))}</span></div>
                  <div class="delta-chip"><span>-edges</span><span class="tabular">-${escapeHtml(String(selected.removedBoundaryEdges ?? 0))}</span></div>
                </div>
                <div class="info-title" style="margin-top:8px;"><span>TOUCHED NODE IDS (${escapeHtml(String(touchedNodeIds.length))})</span></div>
                <ul class="file-list">${touchedNodesHtml}</ul>
              </div>

              <div class="history-detail-col">
                <div class="info-title">
                  <span>COMMIT METADATA</span>
                  <span class="mono">${selected.prNumber ? `PR #${escapeHtml(String(selected.prNumber))}` : 'Direct commit'}${selected.isMergeCommit ? ' · Merge' : ''}</span>
                </div>
                <div style="font-weight:600; font-size:13px; margin-bottom:6px;">${escapeHtml(selected.title)}</div>
                ${
                  selected.prWhy
                    ? `<div class="info-card" style="margin-bottom:10px;">
                         <div class="info-title"><span>WHY</span></div>
                         <div style="font-size:12px;">${escapeHtml(selected.prWhy)}</div>
                       </div>`
                    : ''
                }
                <div class="mono tabular" style="font-size:11px; color:var(--text-secondary); margin-bottom:10px;">
                  <div>SHA: ${escapeHtml(selected.commitSha)}</div>
                  <div>Author date: ${escapeHtml(selected.authorDateIso)}</div>
                </div>
                <div class="info-title"><span>TOUCHED FILES (${escapeHtml(String(touchedFiles.length))})</span></div>
                <ul class="file-list">${touchedFilesHtml}</ul>
              </div>
            </div>
          `
          : '<div class="empty-state">No commits matched the current filter.</div>'
      }
    </div>
  `;
}
