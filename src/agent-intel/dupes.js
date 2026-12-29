'use strict';

const { DUPLICATE_DETECTION: CFG } = require('../../constants'),
  { fingerprintSymbol, jaccardSimilarity, lshBands } = require('../code-analysis/fingerprint'),
  { requireNativeDb } = require('../../utils');

/**
 * Find duplicate code in a repo.
 * Fingerprints all symbols, clusters by Jaccard similarity.
 */
function findDupes(db, repoId, opts = {}) {
  const guard = requireNativeDb(db, 'dupes');
  if (guard) {
    return guard;
  }

  const { threshold = CFG.SIMILARITY_THRESHOLD, topK = CFG.TOP_K_GROUPS, minBodyLength = CFG.MIN_BODY_LENGTH } = opts,
    startTime = Date.now(),
    // Joins the indexed file content so a symbol can be fingerprinted on its
    // full body when the index has it; body_preview (now 50 lines) stays the
    // fallback. A 5-line preview made unrelated one-liners look identical.
    symbols = db
      .prepare(
        `SELECT s.id, s.name, s.kind, s.file_path, s.start_line, s.body_preview,
                s.start_byte, s.end_byte, f.content AS file_content
       FROM code_symbols s
       LEFT JOIN code_files f ON f.id = s.file_id
       WHERE s.repo_id = ? AND s.body_preview IS NOT NULL AND length(s.body_preview) >= ?`,
      )
      .all(repoId, minBodyLength),
    fingerprints = !(symbols.length === 0) ? [] : undefined;

  if (symbols.length === 0) {
    return { duplicate_groups: [], total_symbols_scanned: 0, groups_found: 0, scan_duration_ms: 0 };
  }

  // Fingerprint all symbols — on the fullest body available (indexed file
  // content when the byte range is known, else body_preview).
  const basisBySymbol = new Map();
  for (const sym of symbols) {
    const { body, source } = _fingerprintBody(sym),
      fp = fingerprintSymbol({ ...sym, body_preview: body });
    if (fp) {
      fingerprints.push({ ...fp, symbolId: sym.id, source });
      basisBySymbol.set(sym.id, source);
    }
  }

  // PERF: LSH candidate generation. Previously this was an O(n^2) pairwise
  // Comparison over every fingerprint (each pair running a 128-element
  // Jaccard scan). For 10K symbols that is ~50M pairs × 128 ≈ 6.4B element
  // Comparisons. Instead, band each signature into LSH buckets and only
  // Compare pairs that collide in a band, then verify with exact Jaccard.
  // This preserves the reported threshold (exact Jaccard is still applied to
  // Every candidate) while collapsing the comparison set from O(n^2) to ~O(n).
  const buckets = new Map(),
    neighbors = (() => {
      for (let i = 0; i < fingerprints.length; i++) {
        const keys = lshBands(fingerprints[i].signature, CFG.LSH_ROWS_PER_BAND);
        for (const key of keys) {
          let bucket = buckets.get(key);
          if (!bucket) {
            bucket = [];
            buckets.set(key, bucket);
          }
          bucket.push(i);
        }
      }

      // Build threshold neighbor map from candidate pairs only.

      return new Array(fingerprints.length);
    })();
  for (let i = 0; i < fingerprints.length; i++) {
    neighbors[i] = null;
  }
  // Deduplicate candidate pairs with a compact integer key (lo * N + hi)
  // Rather than a string, which keeps Set memory low even when many LSH
  // Collisions produce a large candidate set. `lo` is always < `hi` here
  // Because the inner loop starts at a + 1 within a bucket that holds each
  // Fingerprint index at most once.
  const N = fingerprints.length,
    seenPairs = new Set();
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) {
      continue;
    }
    for (let a = 0; a < bucket.length; a++) {
      const i = bucket[a];
      for (let b = a + 1; b < bucket.length; b++) {
        const j = bucket[b],
          lo = i < j ? i : j,
          hi = i < j ? j : i,
          pairKey = lo * N + hi;
        if (seenPairs.has(pairKey)) {
          continue;
        }
        seenPairs.add(pairKey);
        if (jaccardSimilarity(fingerprints[i].signature, fingerprints[j].signature) >= threshold) {
          if (!neighbors[i]) {
            neighbors[i] = [];
          }
          if (!neighbors[j]) {
            neighbors[j] = [];
          }
          neighbors[i].push(j);
          neighbors[j].push(i);
        }
      }
    }
  }

  // Greedy clustering, preserving the original "seed + unassigned neighbors"
  // Semantics but now only over verified-similar pairs.
  const groups = [],
    assigned = new Set(),
    duplicateGroups = (() => {
      for (let i = 0; i < fingerprints.length; i++) {
        if (assigned.has(i)) {
          continue;
        }
        const nbrs = neighbors[i],
          cluster = [i];
        if (!nbrs || nbrs.length === 0) {
          continue;
        }

        for (const j of nbrs) {
          if (!assigned.has(j)) {
            cluster.push(j);
          }
        }

        if (cluster.length >= 2) {
          for (const idx of cluster) {
            assigned.add(idx);
          }
          groups.push(cluster);
        }
      }

      // Build output

      return groups.slice(0, topK).map((cluster) => {
        const instances = cluster.map((idx) => ({
          symbol_id: fingerprints[idx].symbolId,
          symbol_name: fingerprints[idx].symbolName,
          file_path: fingerprints[idx].filePath,
          line_start: fingerprints[idx].startLine,
        }));
        // Label what the fingerprint was computed on: the indexed full body
        // (better recall/precision) or the body_preview fallback.
        const fullBody = cluster.every((idx) => fingerprints[idx].source === 'full_body');

        let maxSim = 0;
        for (let a = 0; a < cluster.length; a++) {
          for (let b = a + 1; b < cluster.length; b++) {
            const sim = jaccardSimilarity(fingerprints[cluster[a]].signature, fingerprints[cluster[b]].signature);
            if (sim > maxSim) {
              maxSim = sim;
            }
          }
        }

        {
          const risk = maxSim > 0.85 ? 'high' : maxSim > 0.7 ? 'medium' : 'low',
            primaryName = instances[0].symbol_name,
            recommendation = `Consider merging ${instances.map((i) => i.symbol_name).join(' and ')} into a single implementation.`;

          return {
            intent: `Similar behavior to ${primaryName}`,
            risk,
            detection_type: fullBody ? 'structural_full_body' : 'structural',
            recommendation,
            similarity: Math.round(maxSim * 100) / 100,
            instances,
          };
        }
      });
    })(); // Persist to duplicate_groups / duplicate_instances
  _persistGroups(db, repoId, duplicateGroups);

  return {
    duplicate_groups: duplicateGroups,
    total_symbols_scanned: symbols.length,
    groups_found: duplicateGroups.length,
    scan_duration_ms: Date.now() - startTime,
  };
}

/**
 * The body to fingerprint: the stored byte range inside the indexed file
 * content when available, else body_preview. Capped at the configured body
 * size so a huge symbol does not dominate the scan.
 */
function _fingerprintBody(sym) {
  const content = sym.file_content;
  if (
    typeof content === 'string' &&
    Number.isInteger(sym.start_byte) &&
    Number.isInteger(sym.end_byte) &&
    sym.end_byte > sym.start_byte &&
    sym.start_byte < content.length
  ) {
    const cap = _bodyByteCap(),
      slice = content.slice(sym.start_byte, Math.min(sym.end_byte, sym.start_byte + cap));
    if (slice.trim().length > 0) {
      return { body: slice, source: 'full_body' };
    }
  }
  return { body: sym.body_preview || '', source: 'body_preview' };
}

function _bodyByteCap() {
  try {
    const n = Number(require('../../config').getConfig().symbol_body_bytes);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 8192;
  } catch {
    return 8192;
  }
}

function _persistGroups(db, repoId, groups) {
  db.prepare(
    `DELETE FROM duplicate_instances WHERE group_id IN (SELECT id FROM duplicate_groups WHERE repo_id = ?)`,
  ).run(repoId);
  db.prepare(`DELETE FROM duplicate_groups WHERE repo_id = ?`).run(repoId);

  const insertGroup = db.prepare(
      `INSERT INTO duplicate_groups (repo_id, intent, risk, detection_type, recommendation) VALUES (?, ?, ?, ?, ?)`,
    ),
    insertInstance = db.prepare(
      `INSERT INTO duplicate_instances (group_id, symbol_id, file_path, symbol_name, line_start) VALUES (?, ?, ?, ?, ?)`,
    ),
    tx = db.transaction(() => {
      for (const group of groups) {
        const result = insertGroup.run(repoId, group.intent, group.risk, group.detection_type, group.recommendation),
          groupId = result.lastInsertRowid;
        for (const inst of group.instances) {
          insertInstance.run(groupId, inst.symbol_id, inst.file_path, inst.symbol_name, inst.line_start);
        }
      }
    });
  tx();
}

/**
 * Load persisted duplicate groups for a repo (no re-scan).
 */
function loadDupes(db, repoId) {
  const groups = db.prepare(`SELECT * FROM duplicate_groups WHERE repo_id = ? ORDER BY created_at DESC`).all(repoId),
    instances = db
      .prepare(
        `SELECT * FROM duplicate_instances WHERE group_id IN (SELECT id FROM duplicate_groups WHERE repo_id = ?)`,
      )
      .all(repoId),
    byGroup = new Map();
  for (const inst of instances) {
    if (!byGroup.has(inst.group_id)) {
      byGroup.set(inst.group_id, []);
    }
    byGroup.get(inst.group_id).push(inst);
  }

  return groups.map((g) => ({
    ...g,
    instances: byGroup.get(g.id) || [],
  }));
}

module.exports = { findDupes, loadDupes };
