const codeIndexingService = require('../services/code-indexing'),
  codeSearchService = require('../services/code-search');

async function indexRepo(args) {
  const repoPath = args.path;
  if (!repoPath) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit('Usage: index-repo --path <path> [--name NAME]');
  }
  const { error, repoName } = codeIndexingService.chooseRepoName(repoPath, args.name);
  if (error) {
    return { error };
  }
  // Auto-switch to async when --async, when file count exceeds the configured
  // Threshold, or for explicit full reindex (already slow on large repos).
  if (args.async === true || args.async === 'true' || args.mode === 'full') {
    return codeIndexingService.indexRepoAsyncInternal({}, repoPath, repoName, { mode: 'full' });
  }
  {
    const { getConfig } = require('../config'),
      threshold = getConfig().async_index_file_threshold || 500;
    let fileCount = 0;
    try {
      const { scanRepository } = require('../src/code-index/scanner'),
        scan = scanRepository(repoPath, { ignore: [], respectGitignore: true });
      fileCount = scan && scan.files ? scan.files.length : 0;
    } catch (_) {
      /* Scan errors are not fatal — fall through to sync */
    }
    if (fileCount >= threshold) {
      process.stderr.write(
        `${JSON.stringify({ notice: `Repository has ${fileCount} files (threshold ${threshold}); auto-switching to async.`, fileCount, threshold })}\n`,
      );
      return codeIndexingService.indexRepoAsyncInternal({}, repoPath, repoName, { mode: 'full' });
    }
    return codeIndexingService.indexRepoInternal({ db: require('../db').getDb(), args }, repoPath, repoName);
  }
}

async function indexRepoAsync(args) {
  const repoPath = args.path;
  if (!repoPath) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit('Usage: index-repo-async --path <path> [--name NAME] [--mode full|incremental]');
  }
  const { error, repoName } = codeIndexingService.chooseRepoName(repoPath, args.name);
  if (error) {
    return { error };
  }
  return codeIndexingService.indexRepoAsyncInternal({}, repoPath, repoName, { mode: args.mode || 'full' });
}

function indexStatus(args) {
  const jobId = parseInt(args.job, 10);
  if (!jobId || Number.isNaN(jobId)) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit('Usage: index-status --job <id>');
  }
  return codeIndexingService.indexStatusInternal(jobId);
}

function cancelIndex(args) {
  const jobId = parseInt(args.job, 10);
  if (!jobId || Number.isNaN(jobId)) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit('Usage: cancel-index --job <id>');
  }
  return codeIndexingService.cancelIndexJobInternal(jobId);
}

function listIndexJobs(args) {
  return codeIndexingService.listIndexJobsInternal({
    onlyRunning: args.running === true || args.running === 'true',
    limit: parseInt(args.limit || '20', 10),
  });
}

function reindexRepo(args) {
  // The tools of Pi and MCP describe `name` for index-repo and reindex-repo alike.
  const repo = args.repo || args.name;
  if (!repo) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit('Usage: reindex-repo --repo <repo-name> [--mode full|incremental]');
  }
  return codeIndexingService.reindexRepoInternal(
    { db: require('../db').getDb(), args },
    repo,
    args.mode || 'incremental',
  );
}

function codeRepoHealth(args) {
  const repo = args.repo;
  if (!repo) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit('Usage: health-code-repo --repo <repo-name>');
  }
  return codeIndexingService.codeRepoHealthInternal({ db: require('../db').getDb(), args }, repo);
}

/** The repo that a search is limited to. `all` is no limit, like no repo, unless a repo is called so. */
function repoToSearch({ repo }) {
  const isEveryRepo =
    repo === 'all' && require('../db').sqlJson("SELECT 1 FROM code_repos WHERE name = 'all'").length === 0;
  return repo && !isEveryRepo ? repo : null;
}

function searchCode(args) {
  const query = args.query;
  if (!query) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit(
      'Usage: search-code --query <text> [--repo NAME|all] [--kind TYPE] [--max-results N] [--scope DIR]',
    );
  }
  return codeSearchService.searchCode(
    query,
    repoToSearch(args),
    args.kind || null,
    parseInt(args['max-results'] || '20', 10),
    args.scope || null,
  );
}

function rankedContext(args) {
  const query = args.query;
  if (!query) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit('Usage: ranked-code-context --query <text> [--repo NAME|all] [--token-budget N]');
  }
  return codeSearchService.rankedContext(query, repoToSearch(args), {
    tokenBudget: parseInt(args['token-budget'] || args.tokenBudget || '4000', 10),
    maxResults: parseInt(args['max-results'] || '20', 10),
    kind: args.kind || null,
  });
}

function getCodeSource(args) {
  const repo = args.repo,
    file = args.file,
    name = args.name,
    symbols = String(args.symbol || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  if (repo && symbols.length > 0) {
    return codeSearchService.getCodeSources(repo, symbols, {
      filePath: file || null,
      tokenBudget: parseInt(args['token-budget'], 10) || 0,
    });
  }
  if (!repo || !file || !name) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit(
      'Usage: get-code-source --repo NAME (--symbol A,B [--file PATH] [--token-budget N] | --file PATH --name SYMBOL)',
    );
  }
  return codeSearchService.getCodeSource(repo, file, name);
}

function listCodeRepos() {
  return codeSearchService.listCodeReposInternal();
}

function removeCodeRepo(args) {
  const repo = args.repo;
  if (!repo) {
    const { jsonErrNoExit } = require('../db');
    return jsonErrNoExit('Usage: remove-code-repo --repo <repo-name>');
  }
  return codeSearchService.removeCodeRepoInternal(repo);
}

module.exports = {
  indexRepo,
  indexRepoAsync,
  indexStatus,
  listIndexJobs,
  reindexRepo,
  codeRepoHealth,
  searchCode,
  rankedContext,
  getCodeSource,
  listCodeRepos,
  removeCodeRepo,
  cancelIndex,
};
