#!/usr/bin/env node
// Stage 1 (no-LLM) long-session simulation for the large-context modernization.
//
// Drives the P4 lifecycle cadence without a model:
//   - 400-turn session: Dream fires at 50/100/.../400 (8x, was 1x)
//   - checkpoints fire every 25 turns or after 5 new edited files (was 10 turns -> 40)
//   - runCompactCheap retains `retention.session_summaries` (10, was 1) and softly
//     deletes the rest
// and records the effective getContextBudget() (default + small-window profile),
// db row counts before/after, and the output-compression spill dir size.
//
// Usage:
//   LAPIS_HOME=/tmp/<copy> node bench/long-session-cadence.js
// Refuses to run against the live ~/.pi/memory (set LAPIS_HOME to a disposable copy).

'use strict';

const fs = require('fs'),
  path = require('path'),
  os = require('os');

const home = process.env.LAPIS_HOME;
if (!home) {
  console.error('ERROR: set LAPIS_HOME to a disposable copy (never bench against live ~/.pi/memory).');
  process.exit(2);
}
const liveMemory = path.join(os.homedir(), '.pi', 'memory');
if (path.resolve(home) === path.resolve(os.homedir()) || path.resolve(home) === path.resolve(liveMemory)) {
  console.error('ERROR: LAPIS_HOME points at the live HOME / ~/.pi/memory — aborting.');
  process.exit(2);
}

const {
    shouldDream,
    shouldCheckpoint,
    checkpointInterval,
    checkpointEditTrigger,
    DEFAULT_DREAM_FIRST_TURN,
    DEFAULT_DREAM_EVERY,
    DEFAULT_CHECKPOINT_INTERVAL,
  } = require('../src/hooks-engine/passive-capture'),
  { getContextBudget } = require('../src/hooks-engine/context-builder'),
  { runCompactCheap } = require('../src/memory-domain/compaction'),
  { getConfig } = require('../config'),
  db = require('../db');

const ROW_TABLES = [
  'observations',
  'recall_log',
  'observation_relations',
  'symbol_links',
  'session_log',
  'user_prompts',
];

function rowCounts() {
  const out = {};
  for (const t of ROW_TABLES) {
    try {
      out[t] = db.sqlJson(`SELECT count(*) AS c FROM ${t}`)[0].c;
    } catch {
      out[t] = null;
    }
  }
  return out;
}

function spillStats() {
  const dir = path.join(path.dirname(getConfig().db_path), 'spill');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.txt')) : [];
  let bytes = 0;
  for (const f of files) {
    bytes += fs.statSync(path.join(dir, f)).size;
  }
  return { dir, files: files.length, total_bytes: bytes };
}

function simulate400Turns() {
  const fired = [],
    checkpoints = [];
  let lastDream = 0,
    editedFiles = new Set(),
    editedAtLastCheckpoint = 0;
  const interval = checkpointInterval(),
    trigger = checkpointEditTrigger();
  for (let turn = 1; turn <= 400; turn++) {
    if (shouldDream(turn, lastDream)) {
      fired.push(turn);
      lastDream = turn;
    }
    // Simulate a new edited file every 7 turns so the edit-count trigger fires
    // alongside the turn interval (scenario: steady small edits).
    if (turn % 7 === 0) {
      editedFiles.add(`/repo/src/file-${turn}.js`);
    }
    const editedSince = Math.max(0, editedFiles.size - editedAtLastCheckpoint);
    if (shouldCheckpoint(turn, interval, editedSince)) {
      editedAtLastCheckpoint = editedFiles.size;
      checkpoints.push({ turn, editedSince, totalEdited: editedFiles.size });
    }
  }
  return { fired, checkpoints };
}

// Burst of 5 edited files inside one 25-turn interval fires the edit trigger
// before the next turn-interval boundary.
function simulateEditTriggerBurst() {
  const interval = checkpointInterval(),
    trigger = checkpointEditTrigger(),
    fires = [];
  let editedFiles = new Set(),
    editedAtLastCheckpoint = 0;
  for (let turn = 1; turn <= 40; turn++) {
    if (turn >= 6 && turn <= 10) {
      editedFiles.add(`/repo/src/touch-${turn}.js`);
    }
    const editedSince = Math.max(0, editedFiles.size - editedAtLastCheckpoint);
    if (shouldCheckpoint(turn, interval, editedSince)) {
      editedAtLastCheckpoint = editedFiles.size;
      fires.push({ turn, editedSince });
    }
  }
  return { trigger, fires };
}

function insertCheckpointRows(checkpoints, project) {
  for (const cp of checkpoints) {
    db.sqlRun(
      "INSERT INTO observations (session_id, title, content, type, project, scope, created_at) VALUES (1, ?, ?, 'progress', ?, 'project', datetime('now'))",
      [
        `Progress checkpoint (turn ${cp.turn})`,
        `**What**: Auto-checkpoint at turn ${cp.turn}\n**Where**: Session bench-400\n**Learned**: ${cp.totalEdited} files edited`,
        project,
      ],
    );
  }
}

function retentionProbe() {
  const { DEFAULTS } = require('../config'),
    project = 'bench-long-session-project',
    keep = DEFAULTS.retention.session_summaries,
    seeded = keep + 5;
  db.sqlRun("DELETE FROM observations WHERE project = ? AND type = 'session_summary'", [project]);
  for (let i = 0; i < seeded; i++) {
    db.sqlRun(
      "INSERT INTO observations (session_id, title, content, type, project, scope, created_at) VALUES (1, ?, '**What**: bench summary', 'session_summary', ?, 'project', datetime('now', ?))",
      [`Summary ${i}`, project, `-${seeded - i} minutes`],
    );
  }
  const res = runCompactCheap({
    sqlRun: db.sqlRun,
    sqlJson: db.sqlJson,
    withTransaction: db.withTransaction,
    softDeleteObservation: (id) => db.softDeleteObservation(id),
  });
  const live = db.sqlJson(
    "SELECT id FROM observations WHERE project = ? AND type = 'session_summary' AND deleted_at IS NULL",
    [project],
  );
  const all = db.sqlJson("SELECT id FROM observations WHERE project = ? AND type = 'session_summary'", [project]);
  return {
    configured_keep: keep,
    seeded,
    live_after_compact: live.length,
    soft_deleted_rows_kept: all.length,
    compact_ok: Boolean(res && res.startedAt),
  };
}

function contextBudgetProbe() {
  const c = getContextBudget();
  const smallConfig = {
    context: {
      max_injected_chars: 1800,
      token_budget: 2000,
      prompt_inject_limit: 1,
      navigation_inject_limit: 2,
      snippet_chars: 180,
      preflight: { code: 3, memory: 2, docs: 1 },
      search_max_rows: 50,
    },
  };
  const small = getContextBudget({ config: smallConfig });
  const mid = getContextBudget({ config: {}, contextWindow: 128000 });
  const large = getContextBudget({ config: {}, contextWindow: 1000000 });
  const strip = (b) => ({
    max_injected_chars: b.max_injected_chars,
    token_budget: b.token_budget,
    prompt_inject_limit: b.prompt_inject_limit,
    navigation_inject_limit: b.navigation_inject_limit,
    snippet_chars: b.snippet_chars,
    preflight: b.preflight,
    search_max_rows: b.search_max_rows,
    truncate_content_chars: b.truncate_content_chars,
    window: b.window,
    scaled: b.scaled,
  });
  return { default: strip(c), small_window: strip(small), window_128k: strip(mid), window_1m: strip(large) };
}

db.ensureDb();
const before = rowCounts();
const sim = simulate400Turns(),
  burst = simulateEditTriggerBurst();
insertCheckpointRows(sim.checkpoints, 'bench-long-session-project');
const retention = retentionProbe();
const after = rowCounts();
const report = {
  generated_at: new Date().toISOString(),
  lapis_home: home,
  context_budget: contextBudgetProbe(),
  long_session: {
    turns: 400,
    dream: {
      fires: sim.fired,
      fire_count: sim.fired.length,
      expected: 'every 50 turns (first 50, every 50)',
      config: { first_turn: DEFAULT_DREAM_FIRST_TURN, every_n_turns: DEFAULT_DREAM_EVERY },
    },
    checkpoints: {
      interval: checkpointInterval(),
      edit_trigger: checkpointEditTrigger(),
      legacy_interval: DEFAULT_CHECKPOINT_INTERVAL,
      fires: sim.checkpoints,
      fire_count: sim.checkpoints.length,
      turn_only_fires: 400 / checkpointInterval(),
      old_every_10_turns: 40,
      edit_trigger_burst: burst,
    },
    retention,
  },
  spill_dir: spillStats(),
  db: { row_counts_before: before, row_counts_after: after },
};
console.log(JSON.stringify(report, null, 2));
