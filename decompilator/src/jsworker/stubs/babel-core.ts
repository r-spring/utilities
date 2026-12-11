/**
 * Stands in for `@babel/core` in the worker bundle (see esbuild.config.mjs).
 *
 * `@codemod/utils`, a dependency of webcrack's matchers, re-exports the whole Babel
 * compiler as `Babel`, but neither webcrack nor `@codemod/matchers` uses it. Bundling it
 * would add Babel's compiler and its plugin loader, whose dynamic requires a bundle cannot
 * resolve. Anything that did use it would fail loudly ("is not a function"), and the
 * worker's tests run webcrack from this bundle.
 */
export {};