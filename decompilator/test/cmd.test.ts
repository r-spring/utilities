import { describe, expect, it } from 'vitest';
import { UnsafeArgumentError, batchInvocation, cmdExePath, isBatchFile, quoteCmdArg } from '../src/core/process/cmd.js';

describe('quoteCmdArg', () => {
  it('always quotes, so spaces and cmd.exe operators stay literal', () => {
    expect(quoteCmdArg('plain')).toBe('"plain"');
    expect(quoteCmdArg('with space')).toBe('"with space"');
    expect(quoteCmdArg('a&b|c<d>e(f)')).toBe('"a&b|c<d>e(f)"');
    expect(quoteCmdArg('')).toBe('""');
    expect(quoteCmdArg('C:\\Program Files\\Ghidra 11\\x.exe')).toBe('"C:\\Program Files\\Ghidra 11\\x.exe"');
  });

  it('doubles trailing backslashes so the closing quote is not escaped', () => {
    expect(quoteCmdArg('C:\\out\\')).toBe('"C:\\out\\\\"');
    expect(quoteCmdArg('C:\\out\\\\')).toBe('"C:\\out\\\\\\\\"');
    expect(quoteCmdArg('a\\b')).toBe('"a\\b"');
  });

  it('refuses characters cmd.exe would interpret even inside quotes', () => {
    for (const bad of ['say "hi"', '50%', '%PATH%', 'wow!', 'a^b', 'line\nbreak', 'cr\rhere', 'nul\u0000']) {
      expect(() => quoteCmdArg(bad), bad).toThrow(UnsafeArgumentError);
    }
  });

  it('explains the refusal in plain words', () => {
    try {
      quoteCmdArg('C:\\100% real\\app.exe');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(UnsafeArgumentError);
      expect((err as Error).message).toMatch(/percent sign/);
      expect((err as UnsafeArgumentError).character).toBe('%');
    }
  });
});

describe('batchInvocation', () => {
  const env = { ComSpec: 'C:\\Windows\\system32\\cmd.exe', SystemRoot: 'C:\\Windows' };

  it('runs cmd.exe /d /s /v:off /c with the whole line in one pair of quotes', () => {
    const inv = batchInvocation('C:\\ghidra\\support\\analyzeHeadless.bat', ['C:\\tmp\\proj dir', 'p', '-import', 'C:\\in\\a&b.exe'], env);
    expect(inv.file).toBe('C:\\Windows\\system32\\cmd.exe');
    expect(inv.args).toEqual([
      '/d',
      '/s',
      '/v:off',
      '/c',
      '""C:\\ghidra\\support\\analyzeHeadless.bat" "C:\\tmp\\proj dir" "p" "-import" "C:\\in\\a&b.exe""',
    ]);
  });

  it('refuses an unsafe argument instead of guessing', () => {
    expect(() => batchInvocation('C:\\x.bat', ['50%'], env)).toThrow(UnsafeArgumentError);
    expect(() => batchInvocation('C:\\odd!dir\\x.bat', [], env)).toThrow(UnsafeArgumentError);
  });

  it('finds cmd.exe from ComSpec, else from SystemRoot', () => {
    expect(cmdExePath({ ComSpec: 'D:\\Win\\System32\\cmd.exe' })).toBe('D:\\Win\\System32\\cmd.exe');
    expect(cmdExePath({ ComSpec: 'evil.exe', SystemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(cmdExePath({})).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it('knows batch files by extension', () => {
    expect(isBatchFile('analyzeHeadless.bat')).toBe(true);
    expect(isBatchFile('C:\\x\\RUN.CMD')).toBe(true);
    expect(isBatchFile('java.exe')).toBe(false);
    expect(isBatchFile('analyzeHeadless')).toBe(false);
  });
});
