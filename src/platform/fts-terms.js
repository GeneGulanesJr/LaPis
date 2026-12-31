'use strict';

/**
 * Turns free text into terms FTS5 can match: lowercase [a-z0-9] words without
 * stop words, so no FTS operator or punctuation ever reaches MATCH (#380).
 * Shared by memory search and doc search.
 */

const { getConfig } = require('../../config'),
  DEFAULT_TERMS = 8,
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
    unique = [
      ...new Set(
        query
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length > 2 && !STOP_WORDS.has(w)),
      ),
    ];
  // Use up to `search.fts_terms` most meaningful terms, so FTS5's implicit AND is not over-constrained.
  return unique.slice(0, configured > 0 ? configured : DEFAULT_TERMS).join(' ');
}

/** Whether a text contains more than half of the terms: the bar for a partial match worth showing unasked. */
function matchesMost(text, terms) {
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+/g));
  return terms.filter((term) => words.has(term)).length > terms.length / 2;
}

module.exports = { extractFtsTerms, matchesMost };
