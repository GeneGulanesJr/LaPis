const fs = require('fs'),
  path = require('path'),
  { spawnSync } = require('child_process'),
  { RESULT_LIMITS } = require('../../constants'),
  { hashContent, walkDirForDocs: walkDir } = require('../../utils'),
  { parseMarkdownSections } = require('./markdown-parser'),
  { extractHtmlSections, extractHtmlLinks: parseHtmlLinks } = require('./html-parser'),
  { buildSectionHierarchy } = require('./sections'),
  { extractLinks, isInternalLink, resolveLinks } = require('./links'),
  { extractGlossaryTerms } = require('./glossary'),
  { extractCodeBlocks } = require('./examples'),
  { nameConflict } = require('../platform/repo-names');

function clearRepo(db, repoId) {
  db.prepare('DELETE FROM doc_code_blocks WHERE section_id IN (SELECT id FROM doc_sections WHERE repo_id = ?)').run(
    repoId,
  );
  db.prepare('DELETE FROM doc_links WHERE source_section_id IN (SELECT id FROM doc_sections WHERE repo_id = ?)').run(
    repoId,
  );
  db.prepare('DELETE FROM doc_terms WHERE repo_id = ?').run(repoId);
  db.prepare('DELETE FROM doc_sections WHERE repo_id = ?').run(repoId);
  db.prepare('DELETE FROM doc_files WHERE repo_id = ?').run(repoId);
}

function upsertDocRepo(db, rootPath, repoName) {
  const existingByName = db.prepare('SELECT id FROM doc_repos WHERE name = ?').get(repoName),
    existingByPath = db.prepare('SELECT id FROM doc_repos WHERE path = ?').get(rootPath);
  if (existingByName) {
    if (existingByName.id !== existingByPath?.id) {
      if (existingByPath) {
        // The docs moved, and their new folder has an index by now: this run rebuilds that one under the old name.
        db.prepare('DELETE FROM doc_repos WHERE id = ?').run(existingByPath.id);
      }
      db.prepare('UPDATE doc_repos SET path = ? WHERE id = ?').run(rootPath, existingByName.id);
    }
    clearRepo(db, existingByName.id);
    return existingByName.id;
  }
  if (existingByPath) {
    db.prepare('UPDATE doc_repos SET name = ? WHERE id = ?').run(repoName, existingByPath.id);
    clearRepo(db, existingByPath.id);
    return existingByPath.id;
  }
  return db.prepare('INSERT INTO doc_repos (name, path) VALUES (?, ?) RETURNING id').get(repoName, rootPath).id;
}

function useTx(db, fn) {
  if (typeof db.transaction === 'function') {
    return db.transaction(fn)();
  }
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw e;
  }
}

async function readDocBatch(files) {
  return Promise.all(
    files.map(async (fp) => {
      try {
        const [content, stat] = await Promise.all([fs.promises.readFile(fp, 'utf-8'), fs.promises.stat(fp)]);
        return { filePath: fp, content, stat };
      } catch (e) {
        const warning = { filePath: fp, error: e.message };
        console.warn(`[doc-index] Skipping unreadable doc file ${fp}: ${e.message}`);
        return warning;
      }
    }),
  );
}

/** What git ignores below `rootPath`: exports, drafts and private notes do not belong in the memory database. */
function gitIgnored(rootPath) {
  const { status, stdout } = spawnSync(
    'git',
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    { cwd: rootPath, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  // Git fails outside a repo, and in a folder that is itself ignored: that one was asked for by name, so take it whole.
  return new Set(
    (status === 0 ? stdout.split('\0') : [])
      .filter(Boolean)
      .map((p) => path.join(rootPath, p.replace(/\/$/, '')).normalize()),
  );
}

/** Whether the index has this name already and holds exactly these files, with none changed since. */
function isCurrent(db, rootPath, repoName, files) {
  const repo = db.prepare('SELECT id, name FROM doc_repos WHERE path = ?').get(rootPath);
  if (!repo) {
    return files.length === 0;
  }
  const known = new Map(
    db
      .prepare('SELECT path, mtime FROM doc_files WHERE repo_id = ?')
      .all(repo.id)
      .map((f) => [f.path, f.mtime]),
  );
  return (
    repo.name === repoName &&
    files.length === known.size &&
    files.every((f) => known.get(path.relative(rootPath, f)) === fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs)
  );
}

/** `mode` 'incremental' leaves an index alone when no doc file was added, changed or removed. */
async function indexDocs(db, rootPath, repoName, ignoreGlob, mode = 'full') {
  if (!fs.existsSync(rootPath)) {
    return { error: `Path not found: ${rootPath}` };
  }

  // Walk first, then clear in one transaction: a failed walk or a crash
  // Mid-clear leaves the old index whole instead of half-deleted.
  const files = walkDir(rootPath, ignoreGlob, gitIgnored(rootPath));
  if (mode === 'incremental' && isCurrent(db, rootPath, repoName, files)) {
    return { success: true, repo: repoName, files: files.length, unchanged: true };
  }
  const { error, repoId } = useTx(db, () => {
    const conflict = nameConflict(repoName, rootPath, db.prepare('SELECT name, path FROM doc_repos').all());
    return conflict ? { error: conflict } : { repoId: upsertDocRepo(db, rootPath, repoName) };
  });
  if (error) {
    return { error };
  }
  let totalSections = 0,
    totalLinks = 0,
    totalTerms = 0,
    totalCodeBlocks = 0;
  {
    const warnings = [],
      insertFile = db.prepare(
        'INSERT INTO doc_files (repo_id, path, content, content_hash, mtime) VALUES (?, ?, ?, ?, ?) RETURNING id',
      ),
      insertSection = db.prepare(
        'INSERT INTO doc_sections (repo_id, file_id, title, level, parent_id, content, content_hash, byte_start, byte_end, role, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
      ),
      insertLink = db.prepare(
        'INSERT INTO doc_links (source_section_id, target_path, target_section_id, link_text, is_broken) VALUES (?, ?, ?, ?, ?)',
      ),
      insertTerm = db.prepare(
        'INSERT OR IGNORE INTO doc_terms (repo_id, term, definition, section_id) VALUES (?, ?, ?, ?)',
      ),
      insertCodeBlock = db.prepare(
        'INSERT INTO doc_code_blocks (section_id, lang, content, byte_start, byte_end) VALUES (?, ?, ?, ?, ?)',
      ),
      BATCH_SIZE = RESULT_LIMITS.DOC_BATCH_SIZE;

    function processEntry(entry) {
      const { filePath, content, stat } = entry,
        relPath = path.relative(rootPath, filePath),
        fileId = insertFile.get(repoId, relPath, content, hashContent(content), stat.mtimeMs).id,
        ext = path.extname(filePath).toLowerCase(),
        isHtml = ext === '.html' || ext === '.htm',
        rawSections = isHtml ? extractHtmlSections(content, filePath) : parseMarkdownSections(content, filePath),
        withParent = buildSectionHierarchy(rawSections),
        sectionIdMap = new Map();

      for (let idx = 0; idx < withParent.length; idx++) {
        const sec = withParent[idx],
          parentId = sec.parent_idx !== null ? sectionIdMap.get(sec.parent_idx) || null : null,
          sectionDbId = insertSection.get(
            repoId,
            fileId,
            sec.title,
            sec.level,
            parentId,
            sec.header ? `${sec.header}\n\n${sec.content}` : sec.content,
            sec.content_hash,
            sec.byte_start,
            sec.byte_end,
            sec.role,
            sec.tags,
          ).id;
        sectionIdMap.set(idx, sectionDbId);
        totalSections++;

        if (isHtml) {
          const rawHtmlSlice = content.slice(sec.byte_start, sec.byte_end);
          for (const link of parseHtmlLinks(rawHtmlSlice).filter((l) => isInternalLink(l.href))) {
            insertLink.run(sectionDbId, link.href, null, link.text, 0);
            totalLinks++;
          }
        } else {
          for (const link of extractLinks(sec.content)) {
            if (link.is_internal) {
              insertLink.run(sectionDbId, link.target_path, null, link.link_text, 0);
              totalLinks++;
            }
          }
        }

        if (!isHtml) {
          for (const term of extractGlossaryTerms(sec.content)) {
            insertTerm.run(repoId, term.term, term.definition, sectionDbId);
            totalTerms++;
          }

          for (const block of extractCodeBlocks(sec.content, sec.byte_start)) {
            insertCodeBlock.run(sectionDbId, block.lang, block.content, block.byte_start, block.byte_end);
            totalCodeBlocks++;
          }
        }
      }
    }

    for (let i = 0; i < files.length; i += BATCH_SIZE) {
      // oxlint-disable-next-line no-await-in-loop
      const reads = await readDocBatch(files.slice(i, i + BATCH_SIZE));

      useTx(db, () => {
        for (const entry of reads) {
          if (entry.error) {
            warnings.push({ path: path.relative(rootPath, entry.filePath), error: entry.error });
          } else {
            processEntry(entry);
          }
        }
      });
    }

    {
      const linkResults = resolveLinks(db, repoId);
      db.prepare(
        "UPDATE doc_repos SET file_count = ?, section_count = ?, updated_at = datetime('now') WHERE id = ?",
      ).run(files.length, totalSections, repoId);

      return {
        success: true,
        repo: repoName,
        files: files.length,
        sections: totalSections,
        links: totalLinks,
        terms: totalTerms,
        code_blocks: totalCodeBlocks,
        skipped_files: warnings.length,
        warnings,
        link_resolution: linkResults,
      };
    }
  }
}

async function reindexDocs(db, repoId, mode, ignoreGlob) {
  const repo = db.prepare('SELECT id, name, path FROM doc_repos WHERE id = ?').get(repoId);
  if (!repo) {
    return { error: `Repo ${repoId} not found` };
  }
  return indexDocs(db, repo.path, repo.name, ignoreGlob, mode);
}

module.exports = { indexDocs, reindexDocs, upsertDocRepo, clearRepo, readDocBatch };
