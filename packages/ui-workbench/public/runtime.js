const $ = (id) => document.getElementById(id);

function list(element, lines) {
  element.replaceChildren(
    ...lines.map((line) => Object.assign(document.createElement('li'), { textContent: line })),
  );
}

let recordings = [];

function showFrame() {
  const { frames } = recordings[$('pick').selectedIndex];
  const frame = frames[Number($('scrub').value) - 1];
  $('where').textContent = frame
    ? `Pause ${frame.seq} of ${frames.length}: ${frame.functionName} at ${frame.file}:${frame.line}`
    : 'No pause was recorded.';
  list(
    $('watches'),
    (frame?.watches ?? []).map((w) =>
      w.status === 'read'
        ? `${w.path}: [masked] (${w.type}${w.sameValueGroup ? `, value group ${w.sameValueGroup}` : ''})`
        : `${w.path}: ${w.status.replace('_', ' ')}`,
    ),
  );
}

function showRecording() {
  const recording = recordings[$('pick').selectedIndex];
  if (!recording) return;
  $('note').textContent = recording.cantTell ?? '';
  $('scrub').max = String(Math.max(1, recording.frames.length));
  $('scrub').value = '1';
  list($('entered'), recording.entered.map((n) => `${n.certainty}: ${n.kind} ${n.symbol} at ${n.file}:${n.line}`));
  list($('warnings'), recording.warnings);
  showFrame();
}

$('pick').addEventListener('change', showRecording);
$('scrub').addEventListener('input', showFrame);

const response = await fetch('/api/recordings');
recordings = response.ok ? (await response.json()).recordings : [];
$('pick').replaceChildren(
  ...recordings.map((r) => Object.assign(document.createElement('option'), {
    textContent: `${r.appId} @ ${r.commitSha.slice(0, 12)}`,
  })),
);
if (recordings.length === 0) {
  $('note').textContent = 'No recording is loaded. Start the workbench with --recording <file>.';
} else {
  showRecording();
}
