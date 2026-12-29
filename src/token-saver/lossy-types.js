// Command types whose dedicated compressor replaces the payload the agent asked
// for (a "0 matches" grep, file lists, log bodies, diff hunks) with a summary.
// The generic head/tail compressor keeps the payload instead (#382).
//
// Shared by the Pi tool_result hook (extensions/memory-layer/hooks/
// output-compression.ts) and the CLI/token-saver path (compress-output.js) so
// `lapis run git diff` cannot erase a patch the Pi path preserves.
const LOSSY_TYPES = new Set(['list', 'search', 'logs', 'git-diff']);

/** Route a lossy command type to the generic compressor; leave others alone. */
function resolveCompressionType(commandType) {
  return LOSSY_TYPES.has(commandType) ? 'generic' : commandType;
}

module.exports = { LOSSY_TYPES, resolveCompressionType };
