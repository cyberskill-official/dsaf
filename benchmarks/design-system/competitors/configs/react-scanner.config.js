module.exports = {
  crawlFrom: "./app/src",
  includeSubComponents: true,
  importedFrom: "@acme/ui",
  globs: ["**/!(*.test|*.spec).@(js|ts)?(x)"],
  processors: ["count-components-and-props"],
};
