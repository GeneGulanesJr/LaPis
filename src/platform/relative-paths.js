'use strict';

const path = require('node:path');

/**
 * A copy of a result with the paths below `root` made relative to it: the index
 * stores absolute paths, and the same long prefix on every line is noise. Only
 * strings that start with the root change, so source text stays as it is.
 */
function relativePaths(value, root) {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep,
    walk = (v) => {
      if (typeof v === 'string') {
        return v.startsWith(prefix) ? v.slice(prefix.length) : v;
      }
      if (Array.isArray(v)) {
        return v.map(walk);
      }
      return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
    };
  return walk(value);
}

module.exports = { relativePaths };
