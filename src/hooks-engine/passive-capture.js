'use strict';

/**
 * Hooks-engine: passive-capture
 *
 * Pure payload builder + gating helpers extracted from
 * extensions/memory-layer/hooks/passive-capture.ts. Thresholds are passed as
 * parameters (no state.ts import) so both the Pi extension and the future
 * Claude Code bridge can reuse them.
 */

const path = require('node:path'),
  { uniqueEditedPaths } = require('../claude-code/file-keys');

// A lead-in ("Here's what changed:"), a stock opener or a JSON blob says nothing as a title (#371).
const WEAK_TITLE_RE = /:[\s*_]*$|^\s*\{|^[\s*_]*(?:all good|looking good|here['\u2019]s|here is|here are)\b/i,
  // Same marker memory-domain/context.js AUTO_CAPTURE_LAST matches in SQL.
  AUTO_CAPTURE_PREFIX = '**What**: Auto-detected',
  // Unreviewed regex captures expire unless someone re-saves them on purpose.
  AUTO_CAPTURE_TTL = '7d';

/** Whether a memory row was written by regex passive capture. */
function isAutoCaptured(observation) {
  return typeof observation?.content === 'string' && observation.content.startsWith(AUTO_CAPTURE_PREFIX);
}

/**
 * Build the auto-decision save payload from a matched capture.
 * Mirrors passive-capture.ts:71-84.
 *
 * @param {object} input
 * @param {string} input.text
 * @param {{match:boolean,confidence:string,pattern?:object}} input.capture
 * @param {string} input.project
 * @param {number|string|null} input.sessionId
 * @returns {{title:string,type:string,project:string,scope:string,'expires-in':string,content:string}|null}
 */
function buildAutoDecisionPayload({ text, capture, project, sessionId }) {
  if (!capture || !capture.match || capture.confidence === 'low' || !capture.pattern) {
    return null;
  }

  const lastLine =
    text
      .split('\n')
      .filter((l) => l.trim())
      .pop() || text;
  if (WEAK_TITLE_RE.test(lastLine)) {
    return null;
  }
  const title = `${capture.pattern.label}: ${lastLine.slice(0, 80)}`;

  return {
    title,
    type: capture.pattern.type,
    project: project || 'unknown',
    scope: 'project',
    'expires-in': AUTO_CAPTURE_TTL,
    content: [
      `${AUTO_CAPTURE_PREFIX} ${capture.pattern.label.toLowerCase()} (confidence: ${capture.confidence})`,
      `**Where**: Session ${sessionId || 'unknown'}`,
      `**Learned**: ${text.slice(0, 300)}`,
    ].join('\n'),
  };
}

/**
 * Build the `progress` memory of a checkpoint, with the ten files edited last.
 *
 * @param {object} input
 * @param {string} input.project
 * @param {number|string|null} input.sessionId
 * @param {number} input.turnCount
 * @param {number} input.memoriesSaved
 * @param {Iterable<string>} input.editedFiles  latest edit last
 * @param {string} [input.auditNote]
 */
function buildCheckpointPayload({ project, sessionId, turnCount, memoriesSaved, editedFiles, auditNote = '' }) {
  const files = uniqueEditedPaths(editedFiles).toReversed(),
    more = files.length > 10 ? `\n- … (+${files.length - 10} more files)` : '';
  return {
    title: `Progress checkpoint (turn ${turnCount})`,
    type: 'progress',
    project,
    scope: 'project',
    force: 'true',
    content: [
      `**What**: Auto-checkpoint at turn ${turnCount}`,
      `**Where**: Session ${sessionId}`,
      `**Learned**: ${memoriesSaved} explicit memories saved, ${files.length} files edited`,
      files.length > 0
        ? `Files touched (newest first):\n${files
            .slice(0, 10)
            .map((file) => `- ${path.basename(file)}`)
            .join('\n')}${more}`
        : '',
      auditNote,
    ].join('\n'),
  };
}

// Cadence defaults. The live values come from config.dream / config.checkpoint;
// these are the fallbacks when a caller passes nothing (and for old tests).
const DEFAULT_CHECKPOINT_INTERVAL = 25,
  DEFAULT_DREAM_FIRST_TURN = 50,
  DEFAULT_DREAM_EVERY = 50;

function positiveInt(value, fallback) {
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Shared checkpoint interval (config.checkpoint.interval, default 25). */
function checkpointInterval(config) {
  const cfg = config || safeConfig();
  return positiveInt(cfg?.checkpoint?.interval, DEFAULT_CHECKPOINT_INTERVAL);
}

/** Checkpoint also fires after this many newly edited files (config.checkpoint.edit_trigger). */
function checkpointEditTrigger(config) {
  const cfg = config || safeConfig();
  return positiveInt(cfg?.checkpoint?.edit_trigger, 5);
}

/** config when it can be read, else an empty object (pure helpers never throw). */
function safeConfig() {
  try {
    return require('../../config').getConfig();
  } catch {
    return {};
  }
}

/**
 * Whether a progress checkpoint should fire this turn.
 * Turn-interval boundary (turn % interval === 0 && turn !== 0) **or** the
 * edit-count trigger: `editedSinceCheckpoint` new files since the last
 * checkpoint (config.checkpoint.edit_trigger).
 */
function shouldCheckpoint(turn, interval = DEFAULT_CHECKPOINT_INTERVAL, editedSinceCheckpoint = 0) {
  if (turn !== 0 && turn % interval === 0) {
    return true;
  }
  const trigger = checkpointEditTrigger();
  return trigger > 0 && editedSinceCheckpoint >= trigger;
}

/**
 * Whether the Dream Cycle should trigger this turn.
 * Fires first at `firstTurn` (config.dream.first_turn, default 50) and then
 * every `every` turns (config.dream.every_n_turns, default 50) for the rest of
 * a long session: `turn >= firstAt && (turn - firstAt) % every === 0`.
 *
 * `lastFire` is the turn the dream last fired on (0/null = never). The legacy
 * boolean `true` ("already dreamed") still disables every further run.
 *
 * @param {number} turn
 * @param {number|boolean} [lastFire]
 * @param {{firstTurn?: number, every?: number}} [opts]
 */
function shouldDream(turn, lastFire = 0, opts = {}) {
  if (lastFire === true) {
    return false;
  }
  const cfg = safeConfig(),
    firstTurn = positiveInt(opts.firstTurn, positiveInt(cfg?.dream?.first_turn, DEFAULT_DREAM_FIRST_TURN)),
    every = positiveInt(opts.every, positiveInt(cfg?.dream?.every_n_turns, DEFAULT_DREAM_EVERY));
  if (!(turn >= firstTurn && (turn - firstTurn) % every === 0)) {
    return false;
  }
  return !(typeof lastFire === 'number' && lastFire === turn);
}

/**
 * Session-end fallback: run the Dream Cycle when the session never dreamed but
 * was long enough to have deserved one (config.dream.session_end_min_turns).
 */
function shouldDreamAtSessionEnd(turn, everDreamed, config) {
  if (everDreamed) {
    return false;
  }
  const cfg = config || safeConfig(),
    minTurns = positiveInt(cfg?.dream?.session_end_min_turns, 10);
  return turn >= minTurns;
}

/**
 * Whether auto-decision capture is cooling down.
 * Mirrors passive-capture.ts:59 (Date.now() - lastSave < AUTO_DECISION_COOLDOWN).
 */
function isAutoDecisionCoolingDown(lastSave, now = Date.now(), cooldown = 60000) {
  return now - lastSave < cooldown;
}

module.exports = {
  AUTO_CAPTURE_PREFIX,
  AUTO_CAPTURE_TTL,
  DEFAULT_CHECKPOINT_INTERVAL,
  DEFAULT_DREAM_FIRST_TURN,
  DEFAULT_DREAM_EVERY,
  isAutoCaptured,
  buildAutoDecisionPayload,
  buildCheckpointPayload,
  checkpointInterval,
  checkpointEditTrigger,
  shouldCheckpoint,
  shouldDream,
  shouldDreamAtSessionEnd,
  isAutoDecisionCoolingDown,
};
