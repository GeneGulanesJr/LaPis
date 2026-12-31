'use strict';

/**
 * Turns free text into terms FTS5 can match: lowercase words of letters and digits
 * without stop words, so no FTS operator or punctuation ever reaches MATCH (#380).
 * Accents stay in: FTS5 folds them in the query exactly as in its index.
 * Shared by memory search and doc search.
 */

const { getConfig } = require('../../config'),
  DEFAULT_TERMS = 8,
  WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu,
  // Written without spaces, so FTS5 takes a whole run of such text for one word.
  UNSPACED_RE = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmr}\p{scx=Mymr}]/u,
  // Common words that don't help search
  STOP_WORDS = new Set(
    (
      'a an the is are was were be been being have has had do does did will would could should may ' +
      'might shall can need dare ought used to of in for on with at by from as into through during ' +
      'before after above below between out off over under again further then once and but or nor not ' +
      'so yet both either neither each every all any few more most other some such no only own same ' +
      'than too very just because if when where how what which who whom this that these those it its ' +
      'name also known keep answer concise mention explain file lives implemented'
    ).split(' '),
  );

/** The terms joined with spaces (an implicit AND in FTS5); '' when no word is usable. */
function extractFtsTerms(query) {
  const configured = parseInt(getConfig().search?.fts_terms, 10),
    words = query.normalize('NFC').toLowerCase().match(WORD_RE) || [];
  // One word of unspaced text is left to the substring search, which also finds it inside a longer run.
  if (words.length === 1 && UNSPACED_RE.test(words[0])) {
    return '';
  }
  // Use up to `search.fts_terms` most meaningful terms, so FTS5's implicit AND is not over-constrained.
  return [...new Set(words.filter((w) => w.length > 2 && !STOP_WORDS.has(w)))]
    .slice(0, configured > 0 ? configured : DEFAULT_TERMS)
    .join(' ');
}

/** Lowercase and without accents on Latin letters, like FTS5 stores words. */
function fold(text) {
  return text
    .normalize('NFD')
    .replace(/(?<=\p{Script=Latin})\p{M}+/gu, '')
    .toLowerCase();
}

/** Whether a text contains more than half of the terms: the bar for a partial match worth showing unasked. */
function matchesMost(text, terms) {
  const folded = fold(text),
    words = new Set(folded.match(WORD_RE)),
    contains = (term) => (UNSPACED_RE.test(term) ? folded.includes(term) : words.has(term));
  return terms.filter((term) => contains(fold(term))).length > terms.length / 2;
}

module.exports = { extractFtsTerms, matchesMost };
