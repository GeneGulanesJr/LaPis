const { compressGitDiff } = require('./rules/git-diff'),
  { compressTestOutput } = require('./rules/test-output'),
  { compressInstallOutput } = require('./rules/install-output'),
  { compressFileRead } = require('./rules/file-read'),
  { compressListOutput } = require('./rules/list-output'),
  { compressSearchOutput } = require('./rules/search'),
  { compressLogs } = require('./rules/logs'),
  { compressGeneric } = require('./rules/generic'),
  { LOSSY_TYPES, resolveCompressionType } = require('./lossy-types'),
  COMPRESSORS = {
    'git-diff': compressGitDiff,
    'git-status': compressGeneric,
    test: compressTestOutput,
    install: compressInstallOutput,
    'file-read': compressFileRead,
    list: compressListOutput,
    search: compressSearchOutput,
    logs: compressLogs,
  };

function compressOutput({ commandType, commandArgs, stdout, stderr, exitCode, allowLossy = false }) {
  // Lossy compressors summarize away the payload (the diff hunks, the matches);
  // route them to the generic compressor unless the caller explicitly opts in.
  const effectiveType = allowLossy ? commandType : resolveCompressionType(commandType),
    compressor = COMPRESSORS[effectiveType] || compressGeneric;
  return compressor({ stdout, stderr, exitCode, commandArgs });
}

module.exports = { compressOutput, COMPRESSORS, LOSSY_TYPES, resolveCompressionType };
