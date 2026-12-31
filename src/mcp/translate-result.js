// Module boundary:
// Converts gateway.dispatch() results into the MCP CallToolResult shape.
// Dispatch returns one of:
//   - { error: '...' }                      → tool error
//   - { content: [{type:'text',text}], ...} → already MCP-shaped (rare from dispatch)
//   - any plain object                      → success, JSON-stringified as text
// This module normalizes all three into { content: [{type:'text',text}], isError }.

/**
 * Strip Pi-TUI emoji icons that add noise in non-TUI MCP clients.
 * Only removes a LEADING run of decorative icons on each line — mid-string
 * emoji inside data values (titles, snippets) are preserved, since they may
 * carry meaning.
 *
 * Structure: one or more decorative emoji/symbol chars, each optionally
 * followed by a variation selector (U+FE0F) or ZWJ (U+200D) joiner. The
 * joiner/selector chars are suffixes on a base emoji, NOT standalone
 * alternatives, so they live outside the base class (else a lone orphan
 * selector would remain — which is what originally happened with "⚠️").
 */
// Base decorative ranges, each optionally extended by FE0F/200D modifiers.
const LEADING_ICON_RUN =
  /^\s*(?:[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}][\u{FE0F}\u{200D}]*)+\s*/u;

function stripTuiArtifacts(text) {
  if (typeof text !== 'string') {
    return text;
  }
  return text
    .split('\n')
    .map((line) => line.replace(LEADING_ICON_RUN, '').trimEnd())
    .join('\n')
    .trim();
}

const MAX_CHARS = 100000,
  NARROW_HINT = 'narrow the query or pass top/limit';

function truncate(text, max = MAX_CHARS) {
  if (typeof text !== 'string') {
    return text;
  }
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}\n…[truncated: ${text.length - max} chars omitted — ${NARROW_HINT}]`;
}

/** Every list and long text inside a value, with where it sits and how long it is as JSON. */
function measure(value, at = '', found = []) {
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      const where = Array.isArray(value) ? `${at}[]` : at ? `${at}.${key}` : key;
      if (Array.isArray(item) && item.length > 1) {
        found.push({ rows: item, where, size: JSON.stringify(item).length });
      } else if (typeof item === 'string') {
        found.push({ holder: value, key, where, size: item.length });
      }
      measure(item, where, found);
    }
  }
  return found;
}

/**
 * JSON within `max` characters. Cutting the text would leave broken JSON that looks
 * complete, so whole rows go from the end of the longest list, and a text is cut only
 * when no long list is left; `_truncated` says what is missing.
 */
function fitJson(value, max = MAX_CHARS) {
  let text = JSON.stringify(value);
  if (text.length <= max) {
    return text;
  }
  const copy = JSON.parse(text),
    left = {},
    render = () => {
      const missing = Object.entries(left).map(([where, n]) => `${n} more ${where}`);
      return JSON.stringify({ _truncated: `${missing.join(', ')} — ${NARROW_HINT}`, ...copy });
    };
  // Each round shortens the largest list or text; the bound only guards against a value nothing can shorten.
  for (let round = 0; round < 50 && text.length > max; round++) {
    const parts = measure(copy).toSorted((a, b) => b.size - a.size),
      list = parts.find((p) => p.rows),
      largest = list && list.size > max / 20 ? list : parts.find((p) => p.holder);
    let over = text.length - max + 200;
    if (!largest) {
      break;
    }
    if (largest.rows) {
      let n = 0;
      while (over > 0 && largest.rows.length > 1) {
        over -= JSON.stringify(largest.rows.pop()).length + 1;
        n++;
      }
      left[largest.where] = (left[largest.where] || 0) + n;
    } else {
      const { holder, key, where, size } = largest,
        cut = Math.min(over, size);
      holder[key] = `${holder[key].slice(0, size - cut)}…`;
      left[`characters of ${where}`] = (left[`characters of ${where}`] || 0) + cut;
    }
    text = render();
  }
  return truncate(text, max);
}

/**
 * One text line when the index is behind the code or the confidence is low: the
 * model should know the answer may not match current source. A command's own
 * envelope (`_meta`) wins over the `freshness` that the server found.
 */
function metaWarning(result, freshness) {
  const own = result && typeof result === 'object' ? result._meta : null,
    meta = own && typeof own === 'object' ? own : { freshness };
  const bits = [];
  if (meta.freshness && meta.freshness !== 'fresh') {
    bits.push(`freshness: ${meta.freshness}`);
  }
  if (typeof meta.confidence === 'number' && meta.confidence < 0.6) {
    bits.push(`confidence: ${meta.confidence}`);
  }
  return bits.length
    ? `_meta: ${bits.join(' | ')} — verify against current source (reindex if the code changed)`
    : null;
}

/**
 * @param {unknown} result - output from gateway.dispatch(cmd, args)
 * @param {{ freshness?: string }} [opts] - state of the code index behind the result
 * @returns {{ content: Array<{type:'text', text:string}>, isError?: boolean }}
 */
function toCallToolResult(result, { freshness } = {}) {
  // Null/undefined — dispatch treats this as a failure
  if (result === null || result === undefined) {
    return {
      content: [{ type: 'text', text: 'No result returned from memory engine.' }],
      isError: true,
    };
  }

  if (typeof result !== 'object') {
    return {
      content: [{ type: 'text', text: truncate(String(result)) }],
    };
  }

  const r = result,
    warning = metaWarning(r, freshness);

  // Explicit error envelope from dispatch. A symbol that is not found may be new.
  if (Object.hasOwn(r, 'error') && r.error) {
    return {
      content: [{ type: 'text', text: [truncate(`Error: ${r.error}`), warning].filter(Boolean).join('\n') }],
      isError: true,
    };
  }

  // Already in MCP content shape (dispatch sometimes forwards these)
  if (
    Array.isArray(r.content) &&
    r.content.length > 0 &&
    r.content.every((c) => c && typeof c === 'object' && c.type === 'text')
  ) {
    const text = r.content.map((c) => c.text).join('\n');
    return {
      content: [{ type: 'text', text: truncate(stripTuiArtifacts(text)) }],
      ...(r.isError === true ? { isError: true } : {}),
    };
  }

  // Plain object — serialize as compact JSON. This is the common case for
  // Dispatch results (search results, outlines, analysis, etc.). Compact, not
  // pretty-printed: the indentation was ~20% of every payload and the model
  // reads JSON either way.
  let text;
  try {
    text = fitJson(r);
  } catch {
    text = truncate(String(r));
  }
  return {
    content: [{ type: 'text', text: stripTuiArtifacts(warning ? `${warning}\n${text}` : text) }],
  };
}

module.exports = { toCallToolResult, stripTuiArtifacts, truncate, fitJson, metaWarning };
// Re-export for tests that want to assert the regex is unused externally
module.exports.LEADING_ICON_RUN = LEADING_ICON_RUN;
