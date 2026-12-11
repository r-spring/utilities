import * as path from 'node:path';

/**
 * Running Windows batch files (.bat / .cmd) safely.
 *
 * Node refuses to spawn a batch file without a shell (EINVAL, since the 2024 fix for
 * CVE-2024-27980). We start `cmd.exe /d /s /v:off /c "<line>"` ourselves with
 * `windowsVerbatimArguments`, and build `<line>` from arguments that are each quoted.
 *
 * Inside double quotes cmd.exe treats & | < > ( ) literally, but it still expands
 * %VAR% (and !VAR! when delayed expansion is on), `call` doubles carets, and a quote
 * cannot be escaped at all. Arguments containing any of those are refused rather
 * than guessed at. Trailing backslashes are doubled so the program that finally
 * parses the line (usually java.exe, MSVCRT rules) does not read `\"` as a quote.
 */

export class UnsafeArgumentError extends Error {
  constructor(
    readonly argument: string,
    readonly character: string,
  ) {
    super(
      `Cannot pass ${JSON.stringify(argument)} to a Windows batch file: it contains ${describe(character)}, which cmd.exe would interpret. Rename or move the file so its path does not contain it.`,
    );
    this.name = 'UnsafeArgumentError';
  }
}

function describe(ch: string): string {
  switch (ch) {
    case '"':
      return 'a double quote (")';
    case '%':
      return 'a percent sign (%)';
    case '!':
      return 'an exclamation mark (!)';
    case '^':
      return 'a caret (^)';
    case '\n':
    case '\r':
      return 'a line break';
    case '\u0000':
      return 'a NUL character';
    default:
      return JSON.stringify(ch);
  }
}

const UNSAFE = ['"', '%', '!', '^', '\n', '\r', '\u0000'];

/** Quote one argument for a cmd.exe command line. Throws UnsafeArgumentError. */
export function quoteCmdArg(arg: string): string {
  for (const ch of UNSAFE) {
    if (arg.includes(ch)) throw new UnsafeArgumentError(arg, ch);
  }
  const trailing = /\\+$/.exec(arg)?.[0].length ?? 0;
  return `"${arg}${'\\'.repeat(trailing)}"`;
}

export function isBatchFile(file: string): boolean {
  return /\.(bat|cmd)$/i.test(file);
}

export function cmdExePath(env: NodeJS.ProcessEnv = process.env): string {
  const comspec = env['ComSpec'] ?? env['COMSPEC'];
  if (comspec && path.win32.isAbsolute(comspec) && /\\cmd\.exe$/i.test(comspec)) return comspec;
  return path.win32.join(env['SystemRoot'] ?? env['SYSTEMROOT'] ?? 'C:\\Windows', 'System32', 'cmd.exe');
}

/**
 * The file and argument list to give `spawn` (with `windowsVerbatimArguments: true`)
 * so that cmd.exe runs `batchFile` with exactly `args`.
 */
export function batchInvocation(batchFile: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } {
  const line = [batchFile, ...args].map(quoteCmdArg).join(' ');
  return { file: cmdExePath(env), args: ['/d', '/s', '/v:off', '/c', `"${line}"`] };
}
