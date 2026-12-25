/**
 * For `next dev` (Turbopack): drops the `.js` from a relative import, so
 * `./plain.js` finds `plain.ts`. `@ucch/protocol` is NodeNext TypeScript, some of
 * `src/lib` is written the same way, and Turbopack has no `resolve.extensionAlias`, which does this for the webpack
 * build (next.config.ts).
 */
module.exports = function tsSpecifiers(source) {
  return source.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{1,2}\/[^"'\n]+)\.js\2/g, "$1$2$3$2");
};
