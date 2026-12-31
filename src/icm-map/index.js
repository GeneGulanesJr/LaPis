'use strict';

/**
 * Reads the system map that some repos keep for agents (the icm-architect
 * skill): a folder with `objects/`, one Markdown card per part of the system,
 * and `effects/CONTEXT.md`, which says what a change hits.
 *
 * Read-only and straight from disk, so it needs no index and never edits a map.
 * The map complements the code index: where a card and the source disagree, the
 * source wins.
 */

const fs = require('node:fs'),
  path = require('node:path'),
  { spawnSync } = require('node:child_process'),
  { parseFrontmatter } = require('../platform/frontmatter'),
  ENTRY_FILES = ['AGENTS.md', 'CLAUDE.md', 'README.md', 'CONTEXT.md'],
  // Generated indexes and templates start with `_`; CONTEXT.md is a folder's own guide.
  NOT_A_CARD = /^(?:_|CONTEXT\.md$)/,
  SUMMARY_CHARS = 240,
  GIT_TIMEOUT_MS = 3000,
  STATUS_NOTES = {
    stub: 'stub: not filled in yet',
    stale: 'stale: its author marked it as out of date',
  },
  UNIVERSE_NOTES = {
    leftover: 'leftover: still there, but no longer the main path',
    ghost: 'ghost: named but not wired, do not build on it',
  },
  OUT_OF_DATE = 'its source changed since: card may be out of date; source wins';

const posix = (p) => p.split(path.sep).join('/');

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function subfolders(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** The map's folder, relative to the repo root with forward slashes; null without a complete map. */
function findMap(root) {
  const isMap = (dir) =>
    fs.existsSync(path.join(root, dir, 'effects', 'CONTEXT.md')) && fs.existsSync(path.join(root, dir, 'objects'));
  return (
    ['map', 'docs/map'].find(isMap) ||
    subfolders(root)
      .flatMap((dir) => [`${dir}/map`, dir])
      .find(isMap) ||
    null
  );
}

/** Where to start reading: at most two paths, for one line of session-start context. */
function mapEntry(root) {
  const dir = findMap(root);
  if (!dir) {
    return null;
  }
  let entry = ENTRY_FILES.find((name) => fs.existsSync(path.join(root, dir, name)));
  // A CLAUDE.md that only says `@README.md` is a pointer: name what it points to.
  const included = entry && /^@(\S+)\s*$/.exec((readText(path.join(root, dir, entry)) || '').trim());
  if (included && fs.existsSync(path.join(root, dir, included[1]))) {
    entry = included[1];
  }
  return { entry: entry ? `${dir}/${posix(path.normalize(entry))}` : null, effects: `${dir}/effects/CONTEXT.md` };
}

function listCards(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (NOT_A_CARD.test(e.name)) {
      return [];
    }
    const full = path.join(dir, e.name);
    return e.isDirectory() ? listCards(full) : e.isFile() && e.name.endsWith('.md') ? [full] : [];
  });
}

/** One line of prose: links reduced to their text (their targets are relative to the card), no list markers. */
function plain(markdown) {
  return markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*[-*][ \t]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstSentence(text) {
  const end = /(?<!\b(?:e\.g|i\.e|etc|vs))[.!?](?=\s|$)/.exec(text),
    sentence = end ? text.slice(0, end.index + 1) : text;
  return sentence.length > SUMMARY_CHARS ? `${sentence.slice(0, SUMMARY_CHARS - 1)}…` : sentence;
}

/** Hits and Does not hit from "If you change this"; a section without those labels counts as Hits. */
function waterfall(body) {
  const section = (body.split(/^## If you change this[ \t]*$/m)[1] || '').split(/^## /m)[0],
    [before, doesNotHit = ''] = section.split(/^[ \t]*[-*]?[ \t]*\*\*Does not hit:?\*\*:?/im),
    hits = before.replace(/^[ \t]*[-*]?[ \t]*\*\*Hits:?\*\*:?/im, '');
  return { hits: plain(hits) || null, does_not_hit: plain(doesNotHit) || null };
}

/** Whether the entity was committed again after `commit`; false when git does not know that commit (a shallow clone). */
function changedSince(root, commit, entity) {
  // diff-tree reads commits only. `git diff` would rewrite the user's index, and with it block their next commit.
  const { status } = spawnSync(
    'git',
    ['--literal-pathspecs', 'diff-tree', '-r', '--quiet', commit, 'HEAD', '--', entity],
    {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      stdio: 'ignore',
    },
  );
  return status === 1;
}

function describeCard(root, { file, fields, body, entity }, isChanged) {
  const [, title = path.basename(file, '.md')] = /^# (.*)$/m.exec(body) || [],
    paragraph = (body.split(/^# .*$/m)[1] || '').trim().split(/\r?\n\s*\r?\n|\r?\n(?=## )/)[0],
    [verified = null] = /\d{4}-\d{2}-\d{2}/.exec(fields.verified || '') || [],
    // Either its own field, or behind the date: `2026-12-08 @ 4624c3aa`, `… main@1858020 + working tree`.
    commit =
      /^[0-9a-f]{7,40}$/.exec(fields.commit || '')?.[0] || /@\s*([0-9a-f]{7,40})\b/.exec(fields.verified || '')?.[1],
    changed = commit && isChanged(commit, entity);
  return {
    path: posix(path.relative(root, file)),
    title: plain(title),
    summary: firstSentence(plain(paragraph.startsWith('## ') ? '' : paragraph) || fields.description || plain(title)),
    entity,
    status: fields.status || null,
    universe: fields.universe || null,
    verified,
    ...waterfall(body),
    notes: [STATUS_NOTES[fields.status], UNIVERSE_NOTES[fields.universe], changed ? OUT_OF_DATE : null].filter(Boolean),
  };
}

/** Cards whose `entity` is this file, or else the closest folder above it that has a card. */
function findCards(root, target) {
  const dir = findMap(root);
  if (!dir) {
    return [];
  }
  let best = 0,
    matches = [];
  for (const file of listCards(path.join(root, dir, 'objects'))) {
    const { fields, body } = parseFrontmatter(readText(file) || ''),
      entity = (fields.entity || '').replace(/^`|`$/g, '').replace(/^\.\//, '').replace(/\/+$/, ''),
      score = entity === target ? Infinity : entity && target.startsWith(`${entity}/`) ? entity.length : 0;
    if (score > 0 && score >= best) {
      matches = score > best ? [] : matches;
      best = score;
      matches.push({ file, fields, body, entity });
    }
  }
  // The matches share one entity, so each commit needs only one git call.
  const checked = new Map(),
    isChanged = (commit, entity) => {
      if (!checked.has(commit)) {
        checked.set(commit, changedSince(root, commit, entity));
      }
      return checked.get(commit);
    };
  return matches.map((match) => describeCard(root, match, isChanged));
}

/** The nearest CONTEXT.md in the folders above the file, up to the repo root. */
function folderGuide(root, target) {
  for (let dir = path.posix.dirname(target); ; dir = path.posix.dirname(dir)) {
    const guide = path.posix.join(dir, 'CONTEXT.md');
    if (guide !== target && fs.existsSync(path.join(root, guide))) {
      return guide;
    }
    if (dir === '.') {
      return null;
    }
  }
}

/**
 * What the repo's guide files say about one file.
 * @param {string} root repo root
 * @param {string} file absolute, or relative to the root
 * @returns {{ cards: object[], folder_guide: string|null } | null} null when they say nothing
 */
function getGuide(root, file) {
  const target = posix(path.relative(root, path.resolve(root, file)));
  if (!target || target.startsWith('..')) {
    return null;
  }
  const cards = findCards(root, target),
    folder_guide = folderGuide(root, target);
  return cards.length > 0 || folder_guide ? { cards, folder_guide } : null;
}

/** A card as text; `maxChars` limits Hits and Does not hit, each marked when cut. */
function cardLines(card, maxChars = Infinity) {
  const cut = (text) => (text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text),
    notes = [card.verified ? `verified ${card.verified}` : null, ...card.notes].filter(Boolean).join('; ');
  return [
    `- \`${card.path}\`${notes ? ` (${notes})` : ''}: ${card.summary}`,
    ...(card.hits ? [`  Hits: ${cut(card.hits)}`] : []),
    ...(card.does_not_hit ? [`  Does not hit: ${cut(card.does_not_hit)}`] : []),
  ];
}

module.exports = { findMap, mapEntry, getGuide, cardLines };
