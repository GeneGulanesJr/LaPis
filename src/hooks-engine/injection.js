'use strict';

/**
 * Hooks-engine: injection
 *
 * Turns context sections into the final injected string: leaves out what this
 * session already received, then drops whole low-value sections until the rest
 * fits the host's limit.
 *
 * A section is { key, keep, lines, items?, fingerprint?, always? }:
 *   keep        higher survives longer when over the limit
 *   items       [{ key, hash, lines }], deduped one by one; a null hash marks a title-only entry
 *   fingerprint text that decides "changed", when `lines` holds volatile counts or ages
 *   always      the block header: never deduped, and never a reason to inject
 */

const { createHash } = require('node:crypto');

function hashText(text) {
  return createHash('sha1').update(text).digest('base64').slice(0, 12);
}

/** Identity of a memory's full text; `_hash` is set when the token budget cut the content. */
function memoryHash(o) {
  return o._hash || hashText(`${o.title}\n${o.content || ''}`);
}

/** Build a section from one of the append*(lines, …) renderers; null when it renders nothing. */
function sectionOf(key, keep, append, ...args) {
  const lines = [];
  append(lines, ...args);
  while (lines[0] === '') {
    lines.shift();
  }
  return lines.length > 0 ? { key, keep, lines } : null;
}

function sectionLines(section) {
  return [...section.lines, ...(section.items || []).flatMap((item) => item.lines)];
}

function flattenSections(sections) {
  return sections.flatMap((section, i) => (i > 0 ? ['', ...sectionLines(section)] : sectionLines(section)));
}

function sectionHash(section) {
  return hashText(section.fingerprint || section.lines.join('\n'));
}

/** `known` starts as the session's record and grows with the block, so one block never repeats itself either. */
function unsent(section, known) {
  if (section.always) {
    return section;
  }
  if (!section.items) {
    return known[`s:${section.key}`] === sectionHash(section) ? null : section;
  }
  // A title never blocks the full text; the full text makes the title redundant.
  const items = section.items.filter(({ key, hash }) => {
    if (hash ? known[key] === hash : key in known) {
      return false;
    }
    known[key] = hash || 'title';
    return true;
  });
  return items.length > 0 ? { ...section, items } : null;
}

/**
 * Render the sections this session has not received yet, within `limit`
 * characters. Returns null when nothing is new. `record` ({ key: hash }) is
 * updated in place with what was rendered; anything dropped for size stays
 * unrecorded, so a later prompt can still send it.
 */
function renderInjection({ sections, limit, record = {} }) {
  const known = { ...record },
    kept = sections.map((section) => section && unsent(section, known)).filter(Boolean),
    render = () => flattenSections(kept).join('\n'),
    droppable = () => kept.filter((section) => !section.always);
  if (droppable().length === 0) {
    return null;
  }

  let text = render();
  while (text.length > limit) {
    const candidates = droppable(),
      weakest = candidates.reduce((a, b) => (b.keep < a.keep ? b : a));
    if (weakest.items && weakest.items.length > 1) {
      weakest.items.pop();
    } else if (candidates.length > 1) {
      kept.splice(kept.indexOf(weakest), 1);
    } else {
      text = `${text.slice(0, limit - 1).trimEnd()}…`;
      break;
    }
    text = render();
  }

  for (const section of droppable()) {
    record[`s:${section.key}`] = sectionHash(section);
    for (const { key, hash } of section.items || []) {
      record[key] = hash || 'title';
    }
  }
  return text;
}

module.exports = { renderInjection, flattenSections, sectionOf, memoryHash, hashText };
