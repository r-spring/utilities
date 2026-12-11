import jsBeautify from 'js-beautify/js/src/javascript/index.js';

/**
 * The floor: whatever else fails, JavaScript is at least pretty-printed.
 *
 * js-beautify (MIT) works on tokens, not on a syntax tree, so it also lays out code
 * that does not parse (cut-off files, unusual syntax). It changes only whitespace,
 * plus `\xNN` escapes of printable characters in strings, which it writes out.
 */
export function formatJavaScript(code: string): string {
  const beautify = (typeof jsBeautify === 'function' ? jsBeautify : (jsBeautify as unknown as { default: typeof jsBeautify }).default) as typeof jsBeautify;
  return beautify(code, {
    indent_size: 2,
    indent_char: ' ',
    preserve_newlines: true,
    max_preserve_newlines: 2,
    space_in_paren: false,
    jslint_happy: false,
    space_after_anon_function: true,
    // Not 'preserve-inline': minified code is all inline, and it is what most needs laying out.
    brace_style: 'collapse',
    keep_array_indentation: false,
    break_chained_methods: false,
    unescape_strings: true,
    wrap_line_length: 0,
    end_with_newline: true,
    e4x: true,
    comma_first: false,
    operator_position: 'before-newline',
    indent_empty_lines: false,
    templating: ['none'],
  });
}
