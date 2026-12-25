// js-beautify's JavaScript beautifier on its own, without its CSS/HTML parts and CLI.
declare module 'js-beautify/js/src/javascript/index.js' {
  function jsBeautify(source: string, options?: Record<string, unknown>): string;
  export = jsBeautify;
}
