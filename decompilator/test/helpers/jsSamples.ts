/**
 * Small hand-written bundles in the shapes real bundlers produce, for unit tests. The
 * JavaScript workflow (.github/workflows/decompilator-js.yml) checks the same code paths on output
 * of the real webpack, esbuild and Rollup.
 */

/** Metro development build: module paths, the prelude, `__r(<entry>)`. */
export const METRO_DEV = [
  'var __BUNDLE_START_TIME__=this.nativePerformanceNow?nativePerformanceNow():Date.now(),__DEV__=true,process=this.process||{};',
  '(function (global) { global.__r = function (id) {}; global.__d = function (factory, id, deps) {}; })(this);',
  '__d(function (global, _$$_REQUIRE, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {',
  '  var _math = _$$_REQUIRE(_dependencyMap[0]);',
  '  var total = _math.computeTotal([1, 2]);',
  '  module.exports = "Total: " + total;',
  '},0,[1],"index.js");',
  '__d(function (global, _$$_REQUIRE, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {',
  '  exports.computeTotal = function (items) { return items.length; };',
  '},1,[],"src/util/math.js");',
  '__r(0);',
  '',
].join('\n');

/** Metro production build: minified, ids only. */
export const METRO_PROD = [
  '__d(function(g,r,i,a,m,e,d){var t=r(d[0]);m.exports="Total: "+t.computeTotal([1,2])},0,[1]);',
  '__d(function(g,r,i,a,m,e,d){e.computeTotal=function(n){return n.length}},1,[]);',
  '__r(0);',
  '',
].join('\n');

/**
 * webpack 5 in development mode: modules keyed by path. With `evalDevtool` each module
 * body is an `eval("…")` string, as with webpack's default development devtool.
 */
export function webpack5(modules: Record<string, string>, entry: string, opts: { evalDevtool?: boolean; methodShorthand?: boolean } = {}): string {
  const body = Object.entries(modules)
    .map(([id, code]) => {
      const inner = opts.evalDevtool ? `eval(${JSON.stringify(`${code}\n\n//# sourceURL=webpack://fixture/${id}?`)});` : code;
      // Newer webpack 5 releases write each module as a method: "./src/a.js"(module, exports, require) { … }
      if (opts.methodShorthand) return `${JSON.stringify(id)}(__unused_webpack_module, __webpack_exports__, __webpack_require__) {\n${inner}\n}`;
      return `${JSON.stringify(id)}:\n((__unused_webpack_module, __webpack_exports__, __webpack_require__) => {\n${inner}\n})`;
    })
    .join(',\n');
  return `/******/ (() => { // webpackBootstrap
/******/ \tvar __webpack_modules__ = ({
${body}
/******/ \t});
/******/ \tvar __webpack_module_cache__ = {};
/******/ \tfunction __webpack_require__(moduleId) {
/******/ \t\tvar cachedModule = __webpack_module_cache__[moduleId];
/******/ \t\tif (cachedModule !== undefined) {
/******/ \t\t\treturn cachedModule.exports;
/******/ \t\t}
/******/ \t\tvar module = __webpack_module_cache__[moduleId] = {
/******/ \t\t\texports: {}
/******/ \t\t};
/******/ \t\t__webpack_modules__[moduleId](module, module.exports, __webpack_require__);
/******/ \t\treturn module.exports;
/******/ \t}
/******/ \t(() => {
/******/ \t\t__webpack_require__.d = (exports, definition) => {
/******/ \t\t\tfor(var key in definition) {
/******/ \t\t\t\tif(__webpack_require__.o(definition, key) && !__webpack_require__.o(exports, key)) {
/******/ \t\t\t\t\tObject.defineProperty(exports, key, { enumerable: true, get: definition[key] });
/******/ \t\t\t\t}
/******/ \t\t\t}
/******/ \t\t};
/******/ \t})();
/******/ \t(() => {
/******/ \t\t__webpack_require__.o = (obj, prop) => (Object.prototype.hasOwnProperty.call(obj, prop))
/******/ \t})();
/******/ \t(() => {
/******/ \t\t__webpack_require__.r = (exports) => {
/******/ \t\t\tif(typeof Symbol !== 'undefined' && Symbol.toStringTag) {
/******/ \t\t\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
/******/ \t\t\t}
/******/ \t\t\tObject.defineProperty(exports, '__esModule', { value: true });
/******/ \t\t};
/******/ \t})();
/******/ \tvar __webpack_exports__ = __webpack_require__(${JSON.stringify(entry)});
/******/ })()
;`;
}

/** Two ES modules as webpack 5 compiles them. */
export const WEBPACK_MODULES: Record<string, string> = {
  './src/util/math.js': [
    '__webpack_require__.r(__webpack_exports__);',
    '/* harmony export */ __webpack_require__.d(__webpack_exports__, {',
    '/* harmony export */   computeTotal: () => (/* binding */ computeTotal)',
    '/* harmony export */ });',
    'function computeTotal(items) {',
    '  return items.reduce((sum, item) => sum + item.price, 0);',
    '}',
  ].join('\n'),
  './src/main.js': [
    '__webpack_require__.r(__webpack_exports__);',
    '/* harmony import */ var _util_math_js__WEBPACK_IMPORTED_MODULE_0__ = __webpack_require__("./src/util/math.js");',
    'globalThis.result = "Total: " + (0,_util_math_js__WEBPACK_IMPORTED_MODULE_0__.computeTotal)([{ price: 2 }]);',
  ].join('\n'),
};

/** webpack 4 in production mode: minified, numeric ids, entry set through `n.s`. */
export const WEBPACK4_PROD =
  '!function(e){var t={};function n(r){if(t[r])return t[r].exports;var o=t[r]={i:r,l:!1,exports:{}};return e[r].call(o.exports,o,o.exports,n),o.l=!0,o.exports}n.m=e,n.c=t,n.p="",n(n.s=1)}([function(e,t){t.computeTotal=function(e){return e.length}},function(e,t,n){var r=n(0);window.result="Total: "+r.computeTotal([1,2])}]);\n';

/** A webpack 5 chunk loaded through JSONP. */
export const WEBPACK5_CHUNK =
  '"use strict";(self.webpackChunkfixture=self.webpackChunkfixture||[]).push([[42],{17:(e,t,n)=>{n.r(t),n.d(t,{lazyValue:()=>r});const r="Loaded later"},23:e=>{e.exports={other:1}}}]);\n';

/** The same chunk as newer webpack 5 releases write it: methods. */
export const WEBPACK5_CHUNK_METHODS =
  '"use strict";(self.webpackChunkfixture=self.webpackChunkfixture||[]).push([[42],{17(e,t,n){n.r(t),n.d(t,{lazyValue:()=>r});const r="Loaded later"},23(e){e.exports={other:1}}}]);\n';

/** A production chunk as webpack 5.113 writes it: an Array.isArray guard, a method, and the array form of `d`. */
export const WEBPACK5_CHUNK_ISARRAY =
  '"use strict";(Array.isArray(self.webpackChunkfixture)?self.webpackChunkfixture:self.webpackChunkfixture=[]).push([[899],{899(e,s,a){a.d(s,["lazyMessage",0,"Loaded on demand"])}}]);\n';

/** The development form of the same chunk: bracketed global name, path-named module. */
export const WEBPACK5_CHUNK_ISARRAY_DEV = [
  '"use strict";',
  '(Array.isArray(self["webpackChunkfixture"]) ? self["webpackChunkfixture"] : (self["webpackChunkfixture"] = [])).push([["src_lazy_js"],{',
  '"./src/lazy.js"(__unused_webpack___webpack_module__, __webpack_exports__, __webpack_require__) {',
  '__webpack_require__.r(__webpack_exports__);',
  '__webpack_require__.d(__webpack_exports__, { lazyMessage: () => (lazyMessage) });',
  "const lazyMessage = 'Loaded on demand';",
  '}',
  '}]);',
  '',
].join('\n');

/** Browserify with its standard prelude. */
export const BROWSERIFY = [
  '(function(){function r(e,n,t){function o(i,f){if(!n[i]){if(!e[i]){var c="function"==typeof require&&require;if(!f&&c)return c(i,!0);if(u)return u(i,!0);var a=new Error("Cannot find module \'"+i+"\'");throw a.code="MODULE_NOT_FOUND",a}var p=n[i]={exports:{}};e[i][0].call(p.exports,function(r){var n=e[i][1][r];return o(n||r)},p,p.exports,r,e,n,t)}return n[i].exports}for(var u="function"==typeof require&&require,i=0;i<t.length;i++)o(t[i]);return o}return r})()({1:[function(require,module,exports){',
  "var math = require('./math');",
  'module.exports = "Total: " + math.add(1, 2);',
  '',
  '},{"./math":2}],2:[function(require,module,exports){',
  'exports.add = function (a, b) { return a + b; };',
  '',
  '},{}]},{},[1]);',
  '',
].join('\n');

/** esbuild without minification: a path comment before each module. */
export const ESBUILD_COMMENTS = [
  '"use strict";',
  '(() => {',
  '  var __defProp = Object.defineProperty;',
  '',
  '  // src/util/math.js',
  '  function computeTotal(items) {',
  '    return items.length;',
  '  }',
  '',
  '  // src/util/strings.js',
  '  var GREETING = "Hello from the fixture";',
  '',
  '  // src/main.js',
  '  globalThis.result = GREETING + computeTotal([1, 2]);',
  '})();',
  '',
].join('\n');

/** Minified esbuild: CommonJS modules stay in `__commonJS` wrappers. */
export const ESBUILD_MINIFIED_CJS =
  '(()=>{var c=(t,e)=>()=>(e||t((e={exports:{}}).exports,e),e.exports);var a=c((x,m)=>{m.exports=function(n){return n.length}});var b=c(x=>{x.greeting="Hello"});var r=a();globalThis.result=r([1])+b().greeting;})();\n';

/** Rollup's IIFE output: every module merged into one scope. */
export const ROLLUP_IIFE = [
  '(function () {',
  "  'use strict';",
  '',
  '  function computeTotal(items) {',
  '    return items.length;',
  '  }',
  '',
  "  const GREETING = 'Hello from the fixture';",
  '',
  '  globalThis.result = GREETING + computeTotal([1, 2]);',
  '',
  '})();',
  '',
].join('\n');
