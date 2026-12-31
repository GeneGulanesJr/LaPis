const sourceRetrieval = require('../src/code-index/source-retrieval');

module.exports = {
  searchCodeLike: sourceRetrieval.searchCodeLike,
  searchCode: sourceRetrieval.searchCode,
  getCodeSource: sourceRetrieval.getCodeSource,
  getCodeSources: sourceRetrieval.getCodeSources,
  rankedContext: sourceRetrieval.rankedContext,
  listCodeReposInternal: sourceRetrieval.listCodeRepos,
  removeCodeRepoInternal: sourceRetrieval.removeCodeRepo,
};
