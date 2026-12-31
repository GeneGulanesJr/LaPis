import { cardLines } from '../../icm-map/index.js';

function safePop(val: any): string {
  if (typeof val === 'string') {
    return val.split('/').pop() ?? val;
  }
  return String(val ?? '');
}

// A list the engine did not limit: show `max` of them and say how many are left out.
function capped(items: any[], max: number, line: (item: any) => string): string[] {
  const lines = items.slice(0, max).map(line);
  if (items.length > max) {
    lines.push(`  … (+${items.length - max} more)`);
  }
  return lines;
}

function clip(value: unknown, max: number): string {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function oneLine(value: unknown): string {
  return String(value).replace(/\s+/g, ' ').trim();
}

// The marker for rows the engine left out, when it says how many there were.
function leftOut(total: number | undefined, shown: number): string[] {
  return total && total > shown ? [`  … (+${total - shown} more; raise top)`] : [];
}

// A heading and its lines, or nothing when the list is empty.
function section(title: string, lines: string[]): string[] {
  return lines.length ? ['', title, ...lines] : [];
}

function symbolLine(s: any, indent: string): string {
  const range = s.start_line ? ` (L${s.start_line}-${s.end_line ?? '?'})` : '';
  return `${indent}${s.assessment ? `[${s.assessment}] ` : ''}${s.kind ?? '?'} ${s.name ?? '?'}${s.signature ? `: ${clip(s.signature, 60)}` : ''}${range}`;
}

function outlineLines(outline: any): string[] {
  return [
    ...(outline.classes || []).map((c: any) =>
      [`  📦 ${c.name ?? '?'}`, ...(c.methods || []).map((m: any) => symbolLine(m, '    '))].join('\n'),
    ),
    ...(outline.standalone || []).map((s: any) => symbolLine(s, '  ')),
  ];
}

// One line per file: a popular symbol has dozens of callers in a few files.
function callLines(items: any[]): string[] {
  const files = new Map<string, string[]>();
  for (const c of items) {
    const file = c.file_path ?? 'not in the index';
    if (!files.has(file)) {
      files.set(file, []);
    }
    files.get(file)!.push(`${c.name ?? c.callee_name ?? '?'}${c.depth > 1 ? ` [depth ${c.depth}]` : ''}`);
  }
  return [...files].map(([file, names]) => `  ${file}: ${names.join(', ')}`);
}

const reachedFile = (f: any) =>
    `  [${(f.reachability ?? 0).toFixed(2)}] ${f.path ?? '?'} — via ${(f.signals || []).join(', ')}`,
  reachedSymbol = (s: any) => `  [${(s.reachability ?? 0).toFixed(2)}] ${s.name ?? '?'} (${s.file ?? '?'})`,
  depthPath = (f: any) => `  ${f.path ?? f}${f.depth > 1 ? ` [depth ${f.depth}]` : ''}`,
  testLine = (t: any) =>
    typeof t === 'string'
      ? `  ${t}`
      : `  ${t.file ?? '?'}${t.line ? `:${t.line}` : ''}${t.reasons?.length ? ` - ${t.reasons.join(', ')}` : ''}`,
  docLine = (d: any) => `  ${d.title ?? '?'} — ${d.file ?? '?'}`,
  warningLine = (w: any) => `  ⚠️ ${w.symbol ?? '?'} (${w.file ?? '?'}) — ${w.reason ?? 'similar intent'}`,
  memoryLine = (m: any) =>
    `  [#${m.id ?? '?'}] [${m.type ?? '?'}] ${m.title ?? '?'}${m.auto_captured ? ' (auto-captured, unreviewed)' : ''}${m.snippet ? `\n    ${oneLine(m.snippet)}` : ''}`;

function formatCodingContext(result: any): string {
  const target = result.target || {},
    summary = result.summary,
    outline = result.outline || {},
    blast = result.blast_radius || {},
    deps = result.deps || {},
    complexity = result.complexity,
    churn = result.churn,
    provenance = result.provenance,
    callers = result.callers?.callers || [],
    callees = result.callees?.callees || [],
    affected = blast.affected_files || [],
    imports = [...(deps.upstream || []), ...(deps.downstream || []), ...(deps.edges || [])],
    label = target.symbol ? `${target.symbol} (${target.file ?? '?'})` : (target.file ?? 'target'),
    lines = [`**Coding context:** ${label}`];
  if (target.start_line) {
    lines.push(`Lines ${target.start_line}-${target.end_line ?? '?'}: ${target.signature || target.kind || '?'}`);
  }
  if (target.alternative_count) {
    lines.push(`${target.alternative_count} other symbol(s) share this name; pass file to pick another.`);
  }
  if (summary) {
    lines.push(
      `Risk: ${summary.risk ?? 'unknown'} | review: ${summary.review_bar ?? 'unknown'} | affected files: ${summary.affected_files ?? 0}`,
    );
  }
  if (summary?.reasons?.length) {
    lines.push(`Reasons: ${summary.reasons.join(', ')}`);
  }
  if (complexity) {
    lines.push(
      `Complexity: ${complexity.assessment ?? '?'} (cyclomatic=${complexity.cyclomatic ?? '?'} nesting=${complexity.nesting_depth ?? '?'} lines=${complexity.lines_of_code ?? '?'})`,
    );
  }
  if (churn) {
    lines.push(
      `Churn: ${churn.commits ?? 0} commits, ${churn.unique_authors ?? 0} authors (${churn.churn_per_week ?? '?'}/wk), last ${churn.last_modified ?? '?'}`,
    );
  }
  for (const m of result.coupling?.metrics || result.coupling?.files || []) {
    lines.push(
      `Coupling: Ca=${m.afferent ?? 0} Ce=${m.efferent ?? 0} I=${m.instability ?? '?'} (${m.category ?? '?'})`,
    );
  }
  if (provenance?.authors?.length) {
    lines.push(`Authors: ${provenance.authors.map((a: any) => a.name ?? a).join(', ')}`);
  }
  if (result.guide?.folder_guide) {
    lines.push(`Folder guide: ${result.guide.folder_guide}`);
  }
  if (result.guide?.cards?.length) {
    lines.push(
      '',
      'Map cards (where a card and the source disagree, the source wins):',
      ...result.guide.cards.flatMap((card: any) => cardLines(card)),
    );
  }
  lines.push(
    ...section('Outline:', [
      ...outlineLines(outline),
      ...(outline.omitted ? [`  … (+${outline.omitted} more; raise top)`] : []),
    ]),
    ...section('Callers:', [...callLines(callers), ...leftOut(summary?.direct_callers, callers.length)]),
    ...section('Callees:', [...callLines(callees), ...leftOut(summary?.direct_callees, callees.length)]),
    ...section('Affected files:', [...affected.map(reachedFile), ...leftOut(summary?.affected_files, affected.length)]),
    ...section('Affected symbols:', (blast.affected_symbols || []).map(reachedSymbol)),
    ...section('Blast-radius callers:', callLines(blast.callers || [])),
    ...section('File importers:', (blast.file_importers || []).map(depthPath)),
    ...section('Imported by:', (deps.upstream || []).map(depthPath)),
    ...section('Imports:', (deps.downstream || []).map(depthPath)),
    ...section(
      'Import edges:',
      (deps.edges || []).map((e: any) => `  ${e.source ?? '?'} → ${e.target ?? '?'}`),
    ),
    ...leftOut(summary?.dependency_edges, imports.length),
    ...section('Likely tests:', (result.likely_tests || []).map(testLine)),
  );
  // The engine's related files are mostly the ones above.
  const above = lines.join('\n');
  lines.push(
    ...section(
      'Related files:',
      (result.related_files || []).filter((file: string) => !above.includes(file)).map((file: string) => `  ${file}`),
    ),
    ...section(
      'Next:',
      (result.recommended_next || []).map((step: string) => `  - ${step}`),
    ),
    ...section(
      'Partial errors:',
      (result.partial_errors || []).map((e: any) => `  ${e.analyzer ?? '?'}: ${e.error ?? 'failed'}`),
    ),
  );
  return lines.join('\n');
}

// A source that itself holds a fence needs a longer one around it.
function fenced(source: unknown): string {
  const text = String(source ?? ''),
    fence = text.includes('```') ? '````' : '```';
  return `${fence}\n${text}\n${fence}`;
}

const placeOf = (s: any) => `${s.file ?? '?'}:${s.start_line ?? '?'}-${s.end_line ?? '?'}`;

function formatSources(result: any): string {
  return [
    ...(result.sources || []).map((s: any) =>
      [
        `**${s.symbol ?? '?'}** (${s.kind ?? '?'}) — ${placeOf(s)}${s.stale ? ' (changed since it was indexed: read the file before you edit it)' : ''}`,
        fenced(s.source),
        ...(s.omitted_lines ? [`… (+${s.omitted_lines} more lines; raise token_budget or read the file)`] : []),
        ...(s.same_name
          ? [
              `Same name: ${s.same_name.join(', ')}${s.same_name_total > s.same_name.length ? ` (+${s.same_name_total - s.same_name.length} more)` : ''}`,
            ]
          : []),
      ].join('\n'),
    ),
    ...(result.omitted || []).map(
      (s: any) => `Did not fit the token budget: ${s.symbol} — ${placeOf(s)} (${s.tokens} tokens)`,
    ),
    ...(result.not_found?.length ? [`Not in the index: ${result.not_found.join(', ')}`] : []),
  ].join('\n');
}

function formatRankedContext(result: any): string {
  const items = result.context_items || [];
  if (!items.length) {
    return result.warning || `No context found for ${result.query ?? 'query'}.`;
  }
  const left = (result.items_considered ?? items.length) - items.length,
    blocks = items.map((item: any) => {
      const repo = result.repo ? '' : `${item.repo}: `;
      return `**${item.symbol ?? '?'}** (${item.kind ?? '?'}) — ${repo}${placeOf(item)}${item.summary ? `\n${item.summary}` : ''}\n${fenced(item.source)}`;
    });
  return `**Ranked context:** ${result.query ?? 'query'}\n${blocks.join('\n')}\n${items.length} items, ${result.total_tokens ?? '?'} of ${result.budget_tokens ?? '?'} tokens; ${left} considered did not fit.`;
}

function docIndexSummary(result: any, verb: string): string {
  if (result.error) {
    return `Error: ${result.error}`;
  }
  const name = result.name || result.repo;
  if (result.unchanged) {
    return `✅ Doc repo "${name}" already up to date: ${result.files ?? 0} files (nothing changed)`;
  }
  return [
    `✅ Doc repo "${name}" ${verb}: ${result.sections ?? 0} sections in ${result.files ?? 0} files`,
    ...(result.skipped_files ? [`Skipped ${result.skipped_files} files:`] : []),
    ...capped(result.warnings || [], 10, (w: any) => `  ${w.path ?? '?'}: ${w.error ?? '?'}`),
  ].join('\n');
}

// Fallback for a mode with no dedicated formatter: never emit a mid-token JSON
// cut that looks like a complete payload. Show the raw JSON when it fits, and a
// clearly marked, line-aligned excerpt with a counter when it does not.
function formatUnknownResult(mode: string, result: any): string {
  let json: string;
  try {
    json = JSON.stringify(result ?? null, null, 2) ?? 'null';
  } catch {
    return `[${mode}: result could not be rendered as JSON.]`;
  }
  const CAP = 4000;
  if (json.length <= CAP) {
    return json;
  }
  const cut = json.slice(0, CAP),
    aligned = cut.slice(0, Math.max(cut.lastIndexOf('\n'), 0)) || cut;
  return `[no formatter for "${mode}" — raw result excerpt, ${aligned.length} of ${json.length} chars, truncated: true]\n${aligned}\n\n… (+${json.length - aligned.length} more chars)`;
}

function formatCodeResult(mode: string, result: any): string {
  switch (mode) {
    case 'search': {
      const results = result.results || [];
      if (!results.length) {
        return `No code results found for ${result.query ?? 'query'}.`;
      }
      // Honor the requested `top` instead of a hard-coded 10: a "search again
      // with top: N" hint used to be unsatisfiable because the renderer sliced.
      const requested = Number(result.top ?? result.max_results);
      const cap = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : results.length;
      const shown = results.slice(0, cap);
      const hidden = results.length - shown.length;
      return `**Code search:** ${results.length} result${results.length === 1 ? '' : 's'} for ${result.query ?? 'query'}\n${shown
        .map((r: any, i: number) => {
          const file = r.file ?? r.file_path ?? '?',
            symbol = r.symbol ?? r.symbol_name ?? r.qualified_name ?? r.name ?? '?',
            line = r.line ?? r.start_line ?? '?',
            signature = r.signature ? ` — ${clip(r.signature, 200)}` : '',
            snippet = r.snippet ? `\n    ${clip(oneLine(r.snippet), 300)}` : '',
            // Further lines of a body match, each with its line number.
            more = (r.match_lines || [])
              .slice(1)
              .map((m: any) => `\n    :${m.line} ${clip(oneLine(m.text), 200)}`)
              .join('');
          return `  ${i + 1}. ${symbol} (${file}:${line})${signature}${snippet}${more}`;
        })
        .join('\n')}${hidden > 0 ? `\n… (+${hidden} more)` : ''}${result.note ? `\n${result.note}` : ''}`;
    }
    case 'callers':
    case 'callees': {
      const items = result.callers || result.callees || [],
        dir = mode === 'callers' ? 'Callers of' : 'Callees from',
        lines = items.map(
          (c: any) => `  [depth ${c.depth ?? '?'}] ${c.name ?? c.callee_name ?? '?'} (${c.file_path ?? '?'})`,
        );
      return `**${dir} ${result.symbol ?? '?'}:**\n${lines.length ? lines.join('\n') : '(none found)'}`;
    }
    case 'blast-radius': {
      const aFiles = result.affected_files || [],
        isNewFormat = result.seed_file !== undefined || (aFiles.length > 0 && aFiles[0].reachability !== undefined),
        callers = result.callers || [],
        importers = result.file_importers || [];
      if (isNewFormat) {
        const aSyms = result.affected_symbols || [],
          lines: string[] = [
            `**Blast radius of ${result.symbol ?? result.seed_file ?? '?'}** (${result.seed_file ?? '?'})`,
            `Affected files: ${result.affected_files_total ?? aFiles.length} (by reachability)`,
          ];
        lines.push(...aFiles.map(reachedFile), ...section('Affected symbols:', aSyms.map(reachedSymbol)));
        if (result.note) {
          lines.push('', result.note);
        }
        return lines.join('\n');
      }

      return [
        `**Blast radius of ${result.symbol ?? '?'}** (${result.file ?? '?'})`,
        `Affected files: ${aFiles.length}`,
        callers.length
          ? `\nCallers:\n${callers.map((c: any) => `  [depth ${c.depth ?? '?'}] ${c.name ?? '?'} (${c.file_path ?? '?'})`).join('\n')}`
          : '',
        importers.length
          ? `\nFile importers:\n${importers.map((f: any) => `  [depth ${f.depth ?? '?'}] ${f.path ?? '?'}`).join('\n')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'dead-code': {
      const deadFiles = result.dead_files || [],
        deadSyms = result.dead_symbols || [];
      return [
        `**Dead code analysis** — ${deadFiles.length} dead files, ${deadSyms.length} dead symbols`,
        deadFiles.length ? `Dead files:\n${deadFiles.map((f: any) => `  ${f.path ?? '?'}`).join('\n')}` : '',
        capped(
          deadSyms,
          20,
          (s: any) =>
            `  [${s.confidence ?? '?'}] ${s.name ?? '?'} (${s.file ?? '?'}) — ${(s.signals || []).join(', ')}`,
        ).join('\n'),
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'complexity': {
      if (Array.isArray(result)) {
        const high = result.filter((r: any) => r.assessment === 'high'),
          med = result.filter((r: any) => r.assessment === 'medium');
        return [
          `**Complexity:** ${result.length} functions — ${high.length} high, ${med.length} medium, ${result.length - high.length - med.length} low`,
          ...capped(
            high,
            10,
            (r: any) =>
              `  🔴 ${r.name ?? '?'} (${safePop(r.file_path)}): cyclomatic=${r.cyclomatic ?? '?'} nesting=${r.nesting_depth ?? '?'}`,
          ),
          ...capped(med, 5, (r: any) => `  🟡 ${r.name ?? '?'}: cyclomatic=${r.cyclomatic ?? '?'}`),
        ].join('\n');
      }
      return `**${result.name ?? '?'}** (${safePop(result.file_path)}): cyclomatic=${result.cyclomatic ?? '?'} nesting=${result.nesting_depth ?? '?'} params=${result.param_count ?? '?'} lines=${result.lines_of_code ?? '?'} — ${result.assessment ?? '?'}`;
    }
    case 'deps': {
      const edges = result.edges || [],
        down = result.downstream || [],
        up = result.upstream || [];
      if (down.length || up.length) {
        return [
          down.length
            ? `**Downstream:**\n${down.map((d: any) => `  [${d.depth ?? '?'}] ${d.path ?? '?'}`).join('\n')}`
            : '',
          up.length ? `**Upstream:**\n${up.map((u: any) => `  [${u.depth ?? '?'}] ${u.path ?? '?'}`).join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n');
      }
      return `**Import graph:** ${edges.length} edges\n${edges
        .map((e: any) => `  ${e.source ?? '?'} → ${e.target ?? '?'} (${e.type ?? '?'})`)
        .join('\n')}`;
    }
    case 'outline': {
      const outline = result;
      if (outline.not_found) {
        const suggestions = (outline.suggestions || []).map((file: string) => `  ${file}`);
        return [
          `File not found: ${outline.file ?? '?'}`,
          outline.message || '',
          suggestions.length ? `Suggestions:\n${suggestions.join('\n')}` : '',
          outline.hint || '',
        ]
          .filter(Boolean)
          .join('\n');
      }
      if (outline.directory) {
        const files = (outline.files || []).map((file: string) => `  ${file}`),
          suffix = outline.truncated ? `\n  … (+${Math.max(0, (outline.total_files || 0) - files.length)} more)` : '';
        return `**Directory outline** ${outline.file ?? ''}: ${outline.total_files ?? files.length} files\n${files.join('\n')}${suffix}\nRefine --file to a specific file for symbols.`;
      }
      if (outline.classes) {
        const body = outlineLines(outline).join('\n');
        return body ? `**File outline**\n${body}` : `No symbols found in ${outline.file ?? 'file'}.`;
      }
      return JSON.stringify(outline, null, 2);
    }
    case 'churn': {
      if (result.error) {
        return `Error: ${result.error}`;
      }
      if (result.repo) {
        const files = result.top_files || [],
          left = (result.total_files_changed ?? 0) - files.length;
        return `**${result.repo}** churn (${result.window_days ?? '?'}d): ${result.total_files_changed ?? 0} files changed\n${files
          .map((f: any) => `  ${f.file ?? '?'}: ${f.commits ?? 0} commits (${f.churn_per_week ?? '?'}/wk)`)
          .join('\n')}${left > 0 ? `\n  … (+${left} more)` : ''}`;
      }
      return `**Churn:** ${result.commits ?? 0} commits, ${result.unique_authors ?? 0} authors (${result.churn_per_week ?? '?'}/wk)\n  First: ${result.first_seen ?? '?'} | Last: ${result.last_modified ?? '?'}`;
    }
    case 'hotspots': {
      if (!result.hotspots?.length) {
        return `No hotspots found${result.note ? ` (${result.note})` : '.'}`;
      }
      return result.hotspots
        .map(
          (h: any, i: number) =>
            `${i + 1}. **${h.name ?? '?'}** (${h.kind ?? '?'}) — ${safePop(h.file_path)}\n   Risk: ${h.risk ?? '?'} | Score: ${h.hotspot_score ?? '?'} | Complexity: ${h.cyclomatic ?? '?'} | Commits: ${h.commits ?? 0} | Churn: ${h.churn_per_week ?? '?'}/wk`,
        )
        .join('\n\n');
    }
    case 'cycles': {
      if (!result.cycles?.length) {
        return 'No dependency cycles found — import graph is acyclic.';
      }
      return result.cycles
        .map(
          (c: any, i: number) =>
            `${i + 1}. **Cycle ${i + 1}** (${c.size ?? '?'} files)\n   Files: ${(c.files || []).map((f: string) => safePop(f)).join(' → ')}\n   Edges: ${(c.edges || []).map((e: any) => `${safePop(e.from)} → ${safePop(e.to)}`).join(', ')}`,
        )
        .join('\n\n');
    }
    case 'importance': {
      if (!result.importance?.length) {
        return 'No symbols found.';
      }
      return `Top ${result.importance.length} of ${result.total_symbols ?? result.importance.length} symbols by PageRank:\n\n${result.importance
        .map(
          (s: any, i: number) =>
            `${i + 1}. **${s.name ?? '?'}** (${s.kind ?? '?'}) — ${safePop(s.file_path)} — PageRank: ${s.pagerank ?? '?'}`,
        )
        .join('\n')}`;
    }
    case 'coupling': {
      if (!result.metrics?.length) {
        return 'No coupling data found.';
      }
      return result.metrics
        .map((m: any) => {
          const short = safePop(m.file_path);
          return `**${short}** (${m.category ?? '?'})\n   Ca=${m.afferent ?? 0} Ce=${m.efferent ?? 0} I=${m.instability ?? '?'}`;
        })
        .join('\n\n');
    }
    case 'extractable': {
      if (!result.candidates?.length) {
        return 'No extraction candidates found. Try lowering --min-complexity or --min-callers.';
      }
      return result.candidates
        .map(
          (c: any, i: number) =>
            `${i + 1}. **${c.name ?? '?'}** (${c.kind ?? '?'}) — ${safePop(c.file_path)}\n   Score: ${c.extraction_score ?? '?'} | Complexity: ${c.cyclomatic ?? '?'} | Callers: ${c.caller_file_count ?? 0} files\n   Called from: ${(c.caller_files || []).map((f: string) => safePop(f)).join(', ')}`,
        )
        .join('\n\n');
    }
    case 'hierarchy': {
      if (result.error) {
        return `Error: ${result.error}`;
      }
      let out = `**${result.name ?? '?'}** (${result.kind ?? '?'}) — ${safePop(result.file_path)}`;
      if (result.ancestors?.length) {
        out += `\n\nAncestors: ${result.ancestors.map((a: any) => `${a.name ?? '?'} (${a.kind ?? '?'})`).join(' → ')}`;
      }
      if (result.descendants?.length) {
        out += `\n\nMembers: ${result.descendants.map((d: any) => `${d.name ?? '?'} (${d.kind ?? '?'})`).join(', ')}`;
      }
      if (!result.ancestors?.length && !result.descendants?.length) {
        out += `\n\n(No parent classes or child members found)`;
      }
      return out;
    }
    case 'signal-chains': {
      if (!result.chains?.length) {
        return result.note || 'No signal chains found.';
      }
      return result.chains
        .map((c: any) => {
          const gw = c.gateway || c,
            label = gw.method ? `${gw.method} ${gw.path ?? ''}` : (gw.name ?? '?');
          return `▶ **${label}** (${gw.kind ?? '?'})\n${(c.chain || [])
            .map((s: any, i: number) => `${'  '.repeat(i + 1)}→ ${s.name ?? '?'} (${s.kind || 'fn'})`)
            .join('\n')}`;
        })
        .join('\n\n');
    }
    case 'layer-violations': {
      if (result.error) {
        return `Error: ${result.error}`;
      }
      if (result.note) {
        return result.note;
      }
      if (!result.violations?.length) {
        return 'No layer violations found.';
      }
      return result.violations
        .map(
          (v: any) =>
            `❌ **${v.source_layer ?? '?'}** → **${v.target_layer ?? '?'}**: ${safePop(v.source)} imports ${safePop(v.target)}\n   Rule: ${v.rule ?? '?'}`,
        )
        .join('\n\n');
    }
    case 'coding-context':
      return result.error ? `Error: ${result.error}` : formatCodingContext(result);
    case 'source':
      return result.error ? `Error: ${result.error}` : formatSources(result);
    case 'ranked-context':
      return result.error ? `Error: ${result.error}` : formatRankedContext(result);
    case 'preflight': {
      if (result.error) {
        return `Error: ${result.error}`;
      }
      return [
        `**Preflight:** ${result.task_summary ?? 'task'} — risk: ${result.risk ?? 'unknown'} | duplicate risk: ${result.duplicate_risk ?? 'unknown'}`,
        `Recommended: ${result.recommended_action ?? 'Review relevant context before editing.'}`,
        ...section('Duplicate warnings:', (result.duplicate_warnings || []).map(warningLine)),
        ...section(
          'Likely existing code:',
          (result.likely_existing_code || []).map(
            (c: any) =>
              `  ${c.symbol ?? '?'} (${c.file ?? '?'}:${c.line ?? '?'})${c.signature ? ` — ${oneLine(c.signature)}` : ''}${c.intent ? `\n    Intent: ${c.intent}` : ''}${c.constraints ? `\n    Constraints: ${[c.constraints].flat().join('; ')}` : ''}`,
          ),
        ),
        ...section('Similar past tasks:', (result.similar_past_tasks || []).map(memoryLine)),
        ...section('Related docs:', (result.relevant_docs || []).map(docLine)),
        ...section(
          'Related files:',
          (result.related_files || []).map((f: string) => `  ${f}`),
        ),
        ...section('Likely tests:', (result.tests_likely_affected || []).map(testLine)),
        ...section(
          'Structural duplicates:',
          (result.structural_duplicates || []).map(
            (g: any) =>
              `  ${g.intent ?? 'group'} (${g.risk ?? '?'}): ${(g.instances || []).join(', ')}${g.recommendation ? `\n    ${g.recommendation}` : ''}`,
          ),
        ),
        ...section(
          'Hot at runtime:',
          (result.runtime_hotness?.hot_matches || []).map((h: any) => `  ${h.symbol ?? '?'} (${h.file ?? '?'})`),
        ),
      ].join('\n');
    }
    case 'agent-pack': {
      if (result.error) {
        return `Error: ${result.error}`;
      }
      const context = result.compact_context || {};
      return [
        `**Agent pack:** ${result.task_summary ?? 'task'} — risk: ${result.risk ?? 'unknown'}`,
        `Recommended: ${result.recommended_action ?? 'Review relevant context before editing.'}`,
        ...section(
          'Must read:',
          (result.must_read || []).map((f: string) => `  - ${f}`),
        ),
        ...section(
          'Relevant symbols:',
          (result.relevant_symbols || []).map((s: any) => `  ${s.symbol ?? '?'} (${s.file ?? '?'}:${s.line ?? '?'})`),
        ),
        ...section('Duplicate warnings:', (result.duplicate_warnings || []).map(warningLine)),
        ...section('Past decisions:', (result.past_decisions || []).map(memoryLine)),
        ...section('Related docs:', (context.relevant_docs || []).map(docLine)),
        ...section(
          'Related files:',
          (context.related_files || []).map((f: string) => `  ${f}`),
        ),
        ...section('Likely tests:', (context.tests_likely_affected || []).map(testLine)),
        ...section(
          'Suggested plan:',
          (result.suggested_plan || []).map((step: string, i: number) => `  ${i + 1}. ${step}`),
        ),
      ].join('\n');
    }
    case 'index-repo': {
      if (result.error) {
        return `Error: ${result.error}`;
      }
      if (result.jobId) {
        return `⏳ Indexing started as job ${result.jobId} (${result.filesTotal ?? '?'} files). index-status shows how far it is.`;
      }
      return `✅ Repo "${result.name || result.repo}" indexed: ${result.file_count || 0} files, ${result.symbol_count || 0} symbols`;
    }
    case 'reindex-repo': {
      if (result.error) {
        return `Error: ${result.error}`;
      }
      const reindexSymbols = result.symbol_count || 0,
        reindexExtracted = result.symbols_extracted ?? null,
        reindexUnchanged = result.files_unchanged === result.file_count && !result.files_removed;
      if (reindexUnchanged) {
        // From a git diff, file_count is only the number of files checked, mostly 0.
        const files = result.strategy === 'git-diff' ? '' : `${result.file_count || 0} files, `;
        return `✅ Repo "${result.name || result.repo}" already up-to-date: ${files}${reindexSymbols} symbols (no changes since last index)`;
      }
      {
        const extractedNote = reindexExtracted !== null ? ` (${reindexExtracted} new)` : '',
          removedNote = result.files_removed ? `, ${result.files_removed} removed` : '';
        return `✅ Repo "${result.name || result.repo}" reindexed: ${result.file_count || 0} files${removedNote}, ${reindexSymbols} symbols${extractedNote} (${result.mode || 'incremental'})`;
      }
    }
    case 'health': {
      const diagnostics = result.diagnostics || {},
        lines = [
          `# Index Health: ${result.repo}`,
          '',
          `Score: ${result.health_score}`,
          `Indexed: ${result.indexed_files} files, ${result.indexed_symbols} symbols`,
          `Fresh: ${result.stale ? 'no' : 'yes'}`,
        ];
      if (result.scan) {
        const delta = result.scan.indexed_file_delta;
        lines.push(
          `Discovered: ${result.scan.parseable_files_found} parseable files (${delta >= 0 ? '+' : ''}${delta} vs indexed)`,
        );
      }
      lines.push(
        `Diagnostics: ok=${diagnostics.ok || 0}, zero_symbols=${diagnostics.zero_symbols || 0}, error=${diagnostics.error || 0}`,
      );
      if ((result.recommendations || []).length) {
        lines.push('', 'Recommendations:', ...(result.recommendations || []).map((r: string) => `- ${r}`));
      }
      return lines.join('\n');
    }
    case 'dupes': {
      const groups = result.duplicate_groups || [];
      if (!groups.length) {
        return 'No duplicate code groups found.';
      }
      return `Found ${result.groups_found ?? groups.length} duplicate groups (${result.total_symbols_scanned ?? '?'} symbols scanned, ${result.scan_duration_ms ?? '?'}ms):\n\n${groups
        .map((g: any) => {
          const instances = (g.instances || [])
            .map((i: any) => `  - ${i.symbol_name} in ${safePop(i.file_path)}:${i.line_start ?? '?'}`)
            .join('\n');
          return `**${g.intent || 'Group'}** (${g.risk || '?'}, ${g.detection_type || '?'})\n${instances}`;
        })
        .join('\n\n')}`;
    }
    case 'audit-diff': {
      const violations = result.violations || [],
        lines = [
          `**Audit diff** — risk: ${result.risk || '?'} (score ${result.risk_score ?? '?'}), files checked: ${result.files_checked ?? 0}`,
        ];
      if (result.files_skipped) {
        lines[0] += ` (${result.files_skipped} skipped over the per-audit cap)`;
      }
      if (!violations.length) {
        lines.push('', 'No violations found.');
        return lines.join('\n');
      }
      lines.push('', `Violations (${violations.length}):`);
      lines.push(
        ...capped(violations, 20, (v: any) => `  [${v.severity || '?'}] ${v.type || '?'}: ${v.message || ''}`),
      );
      return lines.join('\n');
    }
    case 'proof-state': {
      if (result.error) {
        return `Error: ${result.error}`;
      }
      const runs = result.runs || [],
        lines = [`**Proof state** — ${result.repo_root ?? '?'}`];
      if (!runs.length) {
        lines.push(
          '',
          'No verifier runs captured for this repo yet. Run a check (tsc / ESLint / tests) or ingest a report.',
        );
        return lines.join('\n');
      }
      for (const run of runs) {
        const summary = run.summary || {},
          parts = Object.entries(summary).map(([k, v]) => `${v} ${k}`),
          totals = run.totals || {};
        lines.push(
          '',
          `**${run.verifier}**${run.verifier_version ? ` (${run.verifier_version})` : ''} — ${parts.join(', ') || 'no units'}`,
          `  commit ${String(run.commit ?? '?').slice(0, 12)}${run.dirty ? ' (dirty worktree)' : ''} | origin ${run.origin ?? '?'}${run.ran_at ? ` | ran ${run.ran_at}` : ''}`,
        );
        if (totals.proved != null || totals.unproved != null) {
          lines.push(
            `  totals: proved=${totals.proved ?? 0} unproved=${totals.unproved ?? 0} justified=${totals.justified ?? 0} flow_errors=${totals.flow_errors ?? 0}`,
          );
        }
        if (run.stale_reason) {
          lines.push(`  ⚠️ stale: ${run.stale_reason}`);
        }
        if (run.partial) {
          lines.push(`  ⚠️ partial run: checked ${run.partial.checked} of ${run.partial.of} ${run.partial.unit}`);
        }
        const open = (run.units || []).filter((u: any) => u.status === 'unproved' || u.status === 'not-analyzed');
        for (const u of open.slice(0, 15)) {
          const checks = (u.open_checks || [])
            .map((c: any) => `${c.line ?? '?'}: ${c.message || c.rule || 'open check'}`)
            .join('; ');
          lines.push(
            `  ✗ ${u.file ?? '?'}${u.line ? `:${u.line}` : ''} ${u.unit ?? '?'} — ${u.status}${checks ? ` (${checks})` : ''}`,
          );
        }
        if (open.length > 15) {
          lines.push(`  … (+${open.length - 15} more open units)`);
        }
      }
      return lines.join('\n');
    }
    case 'enrich-symbols': {
      const total = result.total_symbols ?? 0,
        enriched = result.enriched_count ?? 0,
        skipped = result.skipped_count ?? 0;
      if (result.error) {
        return `Error: ${result.error}`;
      }
      return `Enriched ${enriched} / ${total} symbols (${skipped} skipped).`;
    }
    default:
      return formatUnknownResult(mode, result);
  }
}

function formatDocResult(mode: string, result: any): string {
  switch (mode) {
    case 'index-docs':
      return docIndexSummary(result, 'indexed');
    case 'reindex-docs':
      return docIndexSummary(result, 'reindexed');
    case 'search': {
      const items = result.results || [];
      if (!items.length) {
        return `**Doc search:** 0 results for ${result.query ?? 'query'}.`;
      }
      // Snippets make a doc search actionable without a second read; the
      // section-content read path is `memory-doc section`.
      return `**Doc search:** ${items.length} results${result.degraded === 'or' ? ' (no section has all the words; these match some)' : ''}\n${items
        .map((r: any) => {
          const head = `  [${r.role ?? '?'}] (L${r.level ?? '?'}) ${r.title ?? '?'} — ${r.file_path ?? '?'}`,
            snippet = r.snippet ? `\n    ${String(r.snippet).replace(/\s+/g, ' ')}` : '',
            body = r.content ? `\n    ${String(r.content).split('\n').join('\n    ')}` : '';
          return head + (body || snippet);
        })
        .join('\n')}`;
    }
    case 'section': {
      if (result.error) {
        return `Error: ${result.error}`;
      }
      const body = String(result.content ?? ''),
        // The engine ends a cut body with "…", which is not one of the document's characters.
        left = (result.content_length ?? 0) - body.length + 1;
      return [
        `**${result.title ?? '?'}** (L${result.level ?? '?'}) — ${result.file_path ?? '?'} (section #${result.id ?? '?'})`,
        '',
        body,
        result.truncated
          ? `\n… (${result.content_length ? `+${left} more characters` : 'truncated'}; pass top for more)`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'outline': {
      if (Array.isArray(result)) {
        const walk = (nodes: any[], indent: number) =>
          nodes
            .map(
              (n: any) =>
                `${'  '.repeat(indent)}${'#'.repeat(Math.min(n.level || 1, 6))} ${n.title} [${n.role}]\n${n.children?.length ? walk(n.children, indent + 1) : ''}`,
            )
            .join('');
        return walk(result, 0);
      }
      const files = result.files || [];
      return `**Docs:** ${files.length} files\n${files.map((f: any) => `  ${f.path} (${f.section_count} sections)`).join('\n')}`;
    }
    case 'backlinks': {
      const bl = result.backlinks || [];
      return `**Backlinks:** ${bl.length}\n${bl.map((b: any) => `  ← ${b.source_file ?? '?'}#${b.source_title ?? '?'} ("${b.link_text ?? ''}")`).join('\n')}`;
    }
    case 'broken-links': {
      const bad = result.broken_links || [];
      return `**Broken links:** ${bad.length}\n${capped(
        bad,
        20,
        (l: any) => `  ${l.source_file ?? '?'}: "${l.link_text ?? ''}" → ${l.target_path ?? '?'}`,
      ).join('\n')}`;
    }
    case 'glossary': {
      if (result.error) {
        return result.error;
      }
      if (Array.isArray(result)) {
        return `**Glossary:** ${result.length} terms\n${capped(
          result,
          20,
          (t: any) => `  **${t.term ?? '?'}** — ${t.definition ?? ''}`,
        ).join('\n')}`;
      }
      return `**${result.term ?? '?'}** — ${result.definition ?? ''}`;
    }
    case 'tutorial-path': {
      const chain = result.chain || [];
      return `**Tutorial path:**\n${chain.map((c: any, i: number) => `  ${i + 1}. ${c.title ?? '?'} (section #${c.section_id ?? '?'})`).join('\n')}`;
    }
    case 'code-examples': {
      const examples = result.results || [];
      return `**Code examples:** ${examples.length}\n${examples.map((e: any) => `  ${e.section_title ?? '?'} (${e.file_path ?? '?'}) [${e.lang ?? '?'}]:\n${e.content ?? ''}`).join('\n\n')}`;
    }
    case 'orphans': {
      if (!result.orphans?.length) {
        return 'No orphan sections found — all sections have inbound links.';
      }
      return `Found ${result.total ?? result.orphans.length} orphan sections:\n\n${result.orphans
        .map(
          (s: any) => `- **${s.title ?? '?'}** (L${s.level ?? '?'}) — ${safePop(s.file_path)} [${s.role || 'other'}]`,
        )
        .join('\n')}`;
    }
    case 'coverage': {
      const list = (items: any[], total: number, mark: string) => [
        ...items.map((s: any) => `  ${mark} ${s.name ?? '?'} (${s.kind ?? '?'}) — ${safePop(s.file_path)}`),
        ...(total > items.length ? [`  … (+${total - items.length} more)`] : []),
      ];
      return [
        `Doc coverage: ${result.coverage_pct ?? '?'}% (${result.documented ?? 0}/${result.total_symbols ?? 0} symbols documented)`,
        ...section('**Documented:**', list(result.documented_list || [], result.documented ?? 0, '✅')),
        ...section('**Undocumented:**', list(result.undocumented_list || [], result.undocumented ?? 0, '❌')),
      ].join('\n');
    }
    case 'stale-pages': {
      if (!result.stale?.length && !result.missing?.length) {
        return 'No stale or missing pages found. Docs are up to date.';
      }
      let out = '';
      if (result.stale?.length) {
        out += `**Stale pages** (${result.stale.length} modified since index):\n${result.stale
          .map(
            (s: any) =>
              `  📝 ${s.path ?? '?'} (indexed: ${s.indexed_mtime ? new Date(s.indexed_mtime).toISOString().slice(0, 19) : '?'}, current: ${s.current_mtime ? new Date(s.current_mtime).toISOString().slice(0, 19) : '?'})`,
          )
          .join('\n')}`;
      }
      if (result.missing?.length) {
        if (out) {
          out += '\n';
        }
        out += `**Missing pages** (${result.missing.length} deleted since index):\n${result.missing
          .map((s: any) => `  🗑️ ${s.path ?? '?'}`)
          .join('\n')}`;
      }
      return out || 'No stale or missing pages found.';
    }
    case 'duplicates': {
      if (!result.duplicates?.length) {
        return 'No duplicate sections found.';
      }
      return `Found ${result.total_duplicate_groups ?? result.duplicates.length} duplicate groups:\n\n${result.duplicates
        .map(
          (d: any) =>
            `**Hash ${(d.content_hash ?? '').slice(0, 8)}...** (${d.count ?? '?'} copies)\n${(d.sections || []).map((s: any) => `  - "${s.title ?? '?'}" in ${safePop(s.file_path)}`).join('\n')}`,
        )
        .join('\n\n')}`;
    }
    default:
      return formatUnknownResult(mode, result);
  }
}

export { formatCodeResult, formatDocResult };
