'use strict';

/**
 * Hooks-engine: preflight-assembly
 *
 * Pure preflight/coding-context block assembly extracted from
 * extensions/memory-layer/hooks/context-injection.ts. Imports extractFilePaths
 * from context-builder (shared helper).
 */

const { CONTEXT } = require('../../constants'),
  { extractFilePaths, memoryKey } = require('./context-builder'),
  { sectionOf, hashText } = require('./injection'),
  { cardLines } = require('../icm-map');

function iconForRisk(risk) {
  if (risk === 'high') {
    return '🔴';
  }
  if (risk === 'medium') {
    return '🟡';
  }
  return '🟢';
}

function appendPreflightBlock(lines, result) {
  const code = result.likely_existing_code || [],
    warnings = result.duplicate_warnings || [],
    risk = result.risk,
    action = result.recommended_action,
    docs = result.relevant_docs || [],
    warned = new Set(warnings.map((w) => `${w.symbol}\0${w.file}`)),
    otherCode = code.filter((c) => !warned.has(`${c.symbol}\0${c.file}`)),
    listed = new Set([...warnings, ...code].map((item) => item.file)),
    // The code lines above already name their own files.
    relatedFiles = (result.related_files || []).filter((f) => !listed.has(f));

  if (code.length === 0 && warnings.length === 0 && docs.length === 0 && risk === 'low') {
    return;
  }

  lines.push('');
  lines.push('### Preflight — Before Coding');

  if (warnings.length > 0) {
    const riskIcon = iconForRisk(risk);
    lines.push(`${riskIcon} **Duplicate risk: ${risk}** — existing code may already handle this task.`);
    for (const w of warnings) {
      lines.push(`- ⚠️ \`${w.symbol}\` in \`${w.file}\``);
    }
  } else if (code.length > 0) {
    const riskIcon = iconForRisk(risk);
    lines.push(`${riskIcon} Risk: **${risk}** — related code exists.`);
  }
  for (const c of otherCode) {
    const loc = c.line ? `:${c.line}` : '';
    lines.push(`- \`${c.symbol}\` (${c.kind || 'symbol'}) — \`${c.file}${loc}\``);
  }

  if (relatedFiles.length > 0) {
    lines.push(`Related files: ${relatedFiles.map((f) => `\`${f}\``).join(', ')}`);
  }

  if (docs.length > 0) {
    lines.push(`Related docs: ${docs.map((d) => `${d.title} (\`${d.file}\`)`).join(', ')}`);
  }

  if (action) {
    lines.push(`→ ${action}`);
  }
}

function extractExplicitSymbol(prompt) {
  if (!prompt) {
    return null;
  }

  const codeSymbol = prompt.match(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)`/);
  if (codeSymbol) {
    return codeSymbol[1];
  }

  {
    const callSymbol = prompt.match(/\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\(/);
    if (callSymbol) {
      return callSymbol[1];
    }

    return null;
  }
}

function chooseCodingContextTarget(prompt, preflightResult) {
  const promptFiles = extractFilePaths(prompt || ''),
    explicitSymbol = !(promptFiles.length > 0) ? extractExplicitSymbol(prompt) : undefined;
  if (promptFiles.length > 0) {
    return { file: promptFiles[0] };
  }

  if (explicitSymbol) {
    return { symbol: explicitSymbol };
  }

  const code = preflightResult?.likely_existing_code || [],
    firstCode = code.find((item) => item.symbol || item.file);
  if (firstCode?.symbol) {
    return firstCode.file ? { symbol: firstCode.symbol, file: firstCode.file } : { symbol: firstCode.symbol };
  }
  if (firstCode?.file) {
    return { file: firstCode.file };
  }

  return null;
}

function unwrapAnalysisData(result) {
  if (result && typeof result === 'object' && result.data && typeof result.data === 'object') {
    return result.data;
  }
  return result;
}

function appendCodingContextBlock(lines, result) {
  if (!result || result.error) {
    return;
  }

  const target = result.target || {},
    summary = result.summary || {},
    relatedFiles = result.related_files || [],
    likelyTests = result.likely_tests || [],
    maxFiles = CONTEXT.PREFLIGHT_RELATED_FILES || 3;

  if (!target.symbol && !target.file && relatedFiles.length === 0 && likelyTests.length === 0) {
    return;
  }

  lines.push('');
  lines.push('### Coding Context — Before Editing');

  if (target.symbol) {
    const file = target.file ? ` — \`${target.file}\`` : '';
    lines.push(`Target: \`${target.symbol}\`${file}`);
  } else if (target.file) {
    lines.push(`Target file: \`${target.file}\``);
  }
  if (result.guide?.folder_guide) {
    lines.push(`Folder guide: \`${result.guide.folder_guide}\``);
  }

  if (summary.risk || summary.review_bar) {
    const risk = summary.risk || 'unknown',
      review = summary.review_bar || 'unknown',
      affected = typeof summary.affected_files === 'number' ? ` | affected files: ${summary.affected_files}` : '';
    lines.push(`Risk: **${risk}** | review: **${review}**${affected}`);
  }

  if (relatedFiles.length > 0) {
    lines.push(
      `Review files: ${relatedFiles
        .slice(0, maxFiles)
        .map((f) => `\`${f}\``)
        .join(', ')}`,
    );
  }

  if (likelyTests.length > 0) {
    lines.push(
      `Likely tests: ${likelyTests
        .slice(0, 2)
        .map((test) => `\`${test.file || '?'}\``)
        .join(', ')}`,
    );
  }
}

/** Preflight as sections: the code/doc block, and its memories as openable titles. */
function preflightSections(result) {
  // Same rule as the prompt-matched memories: no session logs, no unreviewed auto-captures.
  const memories = (result.similar_past_tasks || []).filter(
    (m) => !m.auto_captured && !CONTEXT.EXCLUDED_TYPES.includes(m.type),
  );
  return [
    sectionOf('preflight', 60, appendPreflightBlock, result),
    memories.length > 0
      ? {
          key: 'related-memories',
          keep: 35,
          lines: ['### Related Memories (open with `memory-get`)'],
          items: memories.map((m) => ({
            key: memoryKey(m),
            hash: null,
            lines: [`- [#${m.id}] [${m.type}] ${m.title}`],
          })),
        }
      : null,
  ];
}

/** The coding-context block, and the cards the repo's own map has for the target, sent one by one. */
function codingContextSections(result, snippetChars) {
  const cards = result?.guide?.cards || [];
  return [
    sectionOf('coding-context', 70, appendCodingContextBlock, result),
    cards.length > 0
      ? {
          key: 'map-cards',
          keep: 58,
          lines: ['### Map Cards for This File (where a card and the source disagree, the source wins)'],
          items: cards.map((card) => {
            const lines = cardLines(card, snippetChars);
            return { key: `card:${card.path}`, hash: hashText(lines.join('\n')), lines };
          }),
        }
      : null,
  ];
}

module.exports = {
  preflightSections,
  codingContextSections,
  appendPreflightBlock,
  iconForRisk,
  appendCodingContextBlock,
  chooseCodingContextTarget,
  unwrapAnalysisData,
  extractExplicitSymbol,
};
