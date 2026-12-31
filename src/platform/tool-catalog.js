'use strict';

/**
 * OWNS: the single MODE_META source for the memory-code / memory-doc surface.
 *
 * Each entry is `{ command, summary }`: the gateway command the mode maps to,
 * and the one-line "what it answers / when to use it" text shared by the
 * tool-description enum and the help output. Both adapters read this map —
 * the Pi extension (extensions/memory-layer/tools/{code,doc}-tools.ts) and the
 * MCP catalog (src/mcp/tools.js) — so a mode cannot drift between them and the
 * help can never miss a mode (proof-state used to be missing).
 */

const CODE_MODE_META = {
  search: {
    command: 'search-code',
    summary:
      'Ranked code search (name/signature/body). top defaults to 20; each hit carries signature, snippet and body match lines.',
  },
  'ranked-context': {
    command: 'ranked-code-context',
    summary: 'Code search with full source per hit, bounded by --token-budget (default: context budget, 8000 tokens).',
  },
  source: {
    command: 'get-code-source',
    summary:
      'Source of one or more symbols by name or Class.method (--symbol a,b,c), bounded by --token-budget; --file picks one of several same-named symbols.',
  },
  callers: { command: 'call-hierarchy', summary: 'Who calls this symbol, by depth.' },
  callees: { command: 'call-hierarchy', summary: 'What this symbol calls, by depth.' },
  'blast-radius': { command: 'blast-radius', summary: 'Files and symbols reachable if this symbol or file changes.' },
  'dead-code': { command: 'dead-code', summary: 'Unreachable files and uncalled symbols with confidence.' },
  complexity: { command: 'complexity', summary: 'Cyclomatic complexity and nesting per symbol or repo-wide.' },
  deps: { command: 'import-graph', summary: 'Import/imported-by edges for a file (depth-bounded).' },
  outline: { command: 'outline', summary: 'Symbols in one file, or the file list for a directory.' },
  churn: { command: 'churn', summary: 'Commit churn and authors; needs --file.' },
  hotspots: { command: 'hotspots', summary: 'Churn × complexity ranking of the riskiest symbols.' },
  cycles: { command: 'cycles', summary: 'Import cycles in the repo graph.' },
  importance: { command: 'importance', summary: 'Top symbols by PageRank over the call/import graph.' },
  coupling: { command: 'coupling', summary: 'Afferent/efferent coupling and instability per file.' },
  extractable: { command: 'extractable', summary: 'Complex, widely-called candidates worth extracting.' },
  hierarchy: { command: 'hierarchy', summary: 'Ancestors and members of a class/type.' },
  'signal-chains': { command: 'signal-chains', summary: 'Entrypoint → handler signal chains for a symbol or gateway.' },
  'layer-violations': { command: 'layer-violations', summary: 'Imports that break the configured layer rules.' },
  'coding-context': {
    command: 'coding-context',
    summary:
      "Before-edit bundle (outline, callers, deps, tests, risk, the repo's own map card) for a symbol or file; top defaults to 25.",
  },
  preflight: {
    command: 'preflight',
    summary: 'Before-coding check: existing code, duplicates, past decisions, docs. limits default 12/8/5.',
  },
  'agent-pack': { command: 'agent-pack', summary: 'Preflight plus a must-read list and a suggested plan.' },
  health: { command: 'health-code-repo', summary: 'Index health: coverage, staleness, diagnostics.' },
  'index-repo': { command: 'index-repo', summary: 'Index a repo (use --path and --name).' },
  'reindex-repo': {
    command: 'reindex-repo',
    summary: 'Re-index after code or settings changes (e.g. symbol_body_lines).',
  },
  dupes: { command: 'dupes', summary: 'Structurally similar symbol groups.' },
  'audit-diff': { command: 'audit-diff', summary: 'Risk and violations for a list of changed files (--files).' },
  'enrich-symbols': {
    command: 'enrich-symbols',
    summary: 'Derive intent, constraints and summaries for indexed symbols.',
  },
  'proof-state': {
    command: 'proof-state',
    summary: 'Latest tsc/ESLint/test/prover runs with stale flags — the verification status of the repo.',
  },
};

const DOC_MODE_META = {
  search: {
    command: 'doc-search',
    summary: 'Doc search with a section snippet; top defaults to 20, content:true adds the body.',
  },
  section: { command: 'doc-section', summary: 'Read one section body by --section id.' },
  outline: { command: 'doc-outline', summary: 'Heading tree for a file, or the doc file list.' },
  backlinks: { command: 'backlinks', summary: 'Inbound links to a doc section.' },
  'broken-links': { command: 'broken-links', summary: 'Links whose target does not exist.' },
  glossary: { command: 'glossary', summary: 'Glossary terms, or one term definition.' },
  'tutorial-path': { command: 'tutorial-path', summary: 'The tutorial chain starting at a section.' },
  'code-examples': { command: 'code-examples', summary: 'Code blocks matching a query/lang.' },
  orphans: { command: 'doc-orphans', summary: 'Sections with no inbound link.' },
  coverage: { command: 'doc-coverage', summary: 'Documented vs undocumented code symbols.' },
  'stale-pages': { command: 'stale-pages', summary: 'Doc pages modified or deleted since indexing.' },
  duplicates: { command: 'doc-duplicates', summary: 'Sections with identical content hashes.' },
  'index-docs': { command: 'index-docs', summary: 'Index a docs folder (--path).' },
  'reindex-docs': { command: 'reindex-docs', summary: 'Re-index a docs folder or existing doc repo.' },
};

const CODE_MODES = Object.keys(CODE_MODE_META),
  DOC_MODES = Object.keys(DOC_MODE_META);

function toCommandMap(meta) {
  const out = {};
  for (const [mode, entry] of Object.entries(meta)) {
    out[mode] = entry.command;
  }
  return out;
}

const CODE_MODE_TO_COMMAND = toCommandMap(CODE_MODE_META),
  DOC_MODE_TO_COMMAND = toCommandMap(DOC_MODE_META);

/** Help body: mode list + when-to-use, derived from the same map. */
function modeHelpText(meta) {
  return Object.entries(meta)
    .map(([mode, entry]) => `- ${mode} — ${entry.summary}`)
    .join('\n');
}

function codeHelpBody() {
  return `Modes:\n${modeHelpText(CODE_MODE_META)}`;
}

function docHelpBody() {
  return `Modes:\n${modeHelpText(DOC_MODE_META)}`;
}

module.exports = {
  CODE_MODE_META,
  DOC_MODE_META,
  CODE_MODES,
  DOC_MODES,
  CODE_MODE_TO_COMMAND,
  DOC_MODE_TO_COMMAND,
  modeHelpText,
  codeHelpBody,
  docHelpBody,
};
