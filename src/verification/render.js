// The one renderer for check/proof state in injected context (Claude Code,
// Pi and Hermes all reach it through buildContextBlock). It goes before the
// memories so the context cap cannot cut it, and it labels every result as
// the state at the last run, not proof of the current code.

const { getConfig } = require('../../config');

// Rendering sizes come from config.verification (10 checks / 400 chars by
// default; were hard-coded 3 / 220).
const DEFAULT_MAX_CHECKS_SHOWN = 10,
  DEFAULT_MAX_LINE = 400;

function renderSizes(config) {
  const v = (config || getConfig()).verification || {},
    positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback);
  return {
    maxChecksShown: positive(v.gate_max_checks_shown, DEFAULT_MAX_CHECKS_SHOWN),
    maxLine: positive(v.gate_max_line, DEFAULT_MAX_LINE),
  };
}

const MAX_CHECKS_SHOWN = DEFAULT_MAX_CHECKS_SHOWN,
  MAX_LINE = DEFAULT_MAX_LINE;

function age(ingestedAt, now) {
  const t = Date.parse(`${String(ingestedAt).replace(' ', 'T')}Z`);
  if (!Number.isFinite(t)) {
    return '';
  }
  const m = Math.max(0, Math.round((now - t) / 60000));
  return m < 60 ? `${m}m ago` : m < 48 * 60 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

function failures(run) {
  const out = [];
  for (const u of run.units) {
    for (const c of u.open_checks) {
      if (c.status === 'unproved' || c.status === 'flow-error') {
        out.push(
          `${c.file || u.file}${c.line ? `:${c.line}` : ''} ${[c.rule, c.message].filter(Boolean).join(' ')}`.trim(),
        );
      }
    }
  }
  return out;
}

function renderRun(run, now, sizes = renderSizes()) {
  const t = run.totals || {},
    fails = failures(run),
    stale = (run.summary && run.summary.stale) || 0,
    changed = run.changed_since === null ? null : (run.changed_since || []).length,
    when = age(run.ingested_at, now),
    head = `- **${run.verifier}**${when ? ` (${when})` : ''}`;
  let status;
  if (t.unproved || fails.length) {
    const n = t.unproved || fails.length,
      shown = fails.slice(0, sizes.maxChecksShown),
      more = fails.length > shown.length ? `; … (+${fails.length - shown.length} more)` : '';
    status = `✗ ${n} failing${t.proved ? `, ${t.proved} passing` : ''}: ${shown.join('; ')}${more}`;
  } else {
    status = `✓ clean${t.justified ? ` (${t.justified} justified, not proved)` : ''}`;
  }
  const notes = [];
  if (run.partial) {
    notes.push(`partial run: ${run.partial.checked} of ${run.partial.of} ${run.partial.unit}`);
  }
  if (stale) {
    notes.push(`${stale} stale`);
  }
  if (run.stale_reason) {
    notes.push(run.stale_reason);
  } else if (changed) {
    notes.push(`${changed} file${changed === 1 ? '' : 's'} changed since — re-run to confirm`);
  }
  const line = clip(`${head}: ${status}${notes.length ? ` (${notes.join('; ')})` : ''}`, sizes.maxLine),
    full = run.partial && run.partial.full_run;
  if (!full) {
    return [line];
  }
  // A partial run says nothing about what it skipped: keep the last full run's verdict in view.
  const fullFails = failures({ units: full.failures }),
    fullWhen = age(full.ingested_at, now),
    fullShown = fullFails.slice(0, sizes.maxChecksShown),
    fullMore = fullFails.length > fullShown.length ? `; … (+${fullFails.length - fullShown.length} more)` : '',
    fullStatus = fullFails.length
      ? `✗ ${full.totals.unproved || fullFails.length} failing: ${fullShown.join('; ')}${fullMore}`
      : '✓ clean';
  return [line, clip(`  - last full run${fullWhen ? ` (${fullWhen})` : ''}: ${fullStatus}`, sizes.maxLine)];
}

function clip(line, maxLine = MAX_LINE) {
  return line.length > maxLine ? `${line.slice(0, maxLine - 1)}…` : line;
}

/** Context lines for a proof-state result; [] when there are no runs. */
function renderCheckState(state, now = Date.now(), options = {}) {
  if (!state || !Array.isArray(state.runs) || !state.runs.length) {
    return [];
  }
  const sizes = renderSizes(options.config);
  return [
    '### Checks (last runs — hints, not proof; re-run after editing)',
    ...state.runs.flatMap((r) => renderRun(r, now, sizes)),
    '',
  ];
}

module.exports = { renderCheckState, renderSizes, DEFAULT_MAX_CHECKS_SHOWN, DEFAULT_MAX_LINE };
