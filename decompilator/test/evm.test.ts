import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeEvm, base58, disassemble, evmListing, findMetadata, findRuntime, findSelectors, parseHexText, readEvmInput } from '../src/core/bytecode/evm.js';
import { keccak256, keccakHex, toHex } from '../src/core/bytecode/keccak.js';
import { knownSelectors, knownTopics } from '../src/core/bytecode/evmSignatures.js';
import { detectBytes } from '../src/core/detect/index.js';
import { EvmHeimdallHandler, EvmListingHandler } from '../src/core/handlers/evm.js';
import { creationCode, hexText, runtimeCode } from './helpers/evm.js';
import { harness } from './helpers/handlers.js';
import { tempDir, writeFile } from './helpers/tmp.js';

describe('Keccak-256 and the signature list', () => {
  it('hashes like Ethereum', () => {
    expect(toHex(keccak256(new Uint8Array(0)))).toBe('c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
    expect(keccakHex('The quick brown fox jumps over the lazy dog')).toBe('4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15');
    expect(keccakHex('Transfer(address,address,uint256)')).toBe('ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
  });

  it('names well-known selectors and topics', () => {
    const s = knownSelectors();
    expect(s.get('a9059cbb')).toEqual(['transfer(address,uint256)']);
    expect(s.get('70a08231')).toEqual(['balanceOf(address)']);
    expect(s.get('095ea7b3')).toEqual(['approve(address,uint256)']);
    expect(s.get('23b872dd')).toEqual(['transferFrom(address,address,uint256)']);
    expect(s.get('01ffc9a7')).toEqual(['supportsInterface(bytes4)']);
    expect(s.get('08c379a0')).toEqual(['Error(string)']);
    expect(s.get('4e487b71')).toEqual(['Panic(uint256)']);
    expect(knownTopics().get('8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925')).toBe('Approval(address,address,uint256)');
  });

  it('writes IPFS hashes in base58', () => {
    expect(base58(Uint8Array.from([0, 0, 1]))).toBe('112');
    expect(base58(Buffer.from('hello world'))).toBe('StV1DL6CwTryKyV');
  });
});

describe('EVM input', () => {
  it('reads hex text with or without 0x, spaces and line breaks', () => {
    expect(Array.from(parseHexText(Buffer.from('0x6080 6040\n52\n')) ?? [])).toEqual([0x60, 0x80, 0x60, 0x40, 0x52]);
    expect(Array.from(parseHexText(Buffer.from('"6080"')) ?? [])).toEqual([0x60, 0x80]);
    expect(parseHexText(Buffer.from('608'))).toBeUndefined();
    expect(parseHexText(Buffer.from('60zz'))).toBeUndefined();
    expect(readEvmInput(Buffer.from('0x6080604052')).encoding).toBe('hex');
    expect(readEvmInput(runtimeCode()).encoding).toBe('binary');
  });

  it('disassembles PUSH data, PUSH0 and a PUSH cut off at the end', () => {
    const ins = disassemble(Uint8Array.from([0x5f, 0x61, 0x12, 0x34, 0x1e, 0x5c, 0x0c, 0x62, 0x01]));
    expect(ins.map((i) => i.name)).toEqual(['PUSH0', 'PUSH2', 'CLZ', 'TLOAD', undefined, 'PUSH3']);
    expect(ins.map((i) => i.pc)).toEqual([0, 1, 4, 5, 6, 7]);
    expect(ins[5]?.truncated).toBe(true);
  });
});

describe('EVM analysis', () => {
  it('finds the metadata trailer of Solidity', () => {
    const m = findMetadata(runtimeCode());
    expect(m?.compiler).toBe('solc 0.8.30');
    expect(m?.offset).toBe(0x25);
    expect(m?.length).toBe(53);
    const ipfs = m?.fields.find(([k]) => k === 'ipfs')?.[1] ?? '';
    expect(ipfs).toMatch(/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/);
  });

  it('finds the metadata trailer of Vyper 0.4 (a CBOR array)', () => {
    const cbor = [0x84, 0x18, 0x64, 0x80, 0x00, 0xa1, 0x65, ...Buffer.from('vyper'), 0x83, 0x00, 0x04, 0x00];
    const code = Uint8Array.from([0x5f, 0x5f, 0xfd, ...cbor, 0x00, cbor.length]);
    const m = findMetadata(code);
    expect(m?.compiler).toBe('vyper 0.4.0');
    expect(m?.fields).toContainEqual(['runtime size', '100']);
  });

  it('ignores endings that are not metadata', () => {
    expect(findMetadata(Uint8Array.from([0x60, 0x80, 0x00, 0x02]))).toBeUndefined();
    expect(findMetadata(Uint8Array.from([0xa1, 0x61, 0x78, 0x01, 0x00, 0x04]))).toBeUndefined(); // {"x": 1}: no known key
  });

  it('splits creation code into constructor, runtime and constructor arguments', () => {
    const code = creationCode();
    expect(findRuntime(code)).toEqual({ offset: 28, size: runtimeCode().length, method: 'codecopy' });
    const a = analyzeEvm(readEvmInput(Buffer.from(hexText(code))));
    expect(a.encoding).toBe('hex');
    expect(a.kind).toBe('creation');
    expect(a.constructorCode?.length).toBe(28);
    expect(Array.from(a.runtime)).toEqual(Array.from(runtimeCode()));
    expect(a.trailing?.length).toBe(64);
    expect(a.metadata?.compiler).toBe('solc 0.8.30');
    expect(a.runtimeBody.length).toBe(0x25);
  });

  it('falls back to the usual first bytes of the runtime code', () => {
    // A constructor whose CODECOPY arguments are not constants.
    const code = Uint8Array.from([0x60, 0x80, 0x60, 0x40, 0x52, 0x36, 0x36, 0x5f, 0x39, 0x36, 0x5f, 0xf3, 0xfe, ...runtimeCode()]);
    expect(findRuntime(code)).toEqual({ offset: 13, size: runtimeCode().length, method: 'pattern' });
  });

  it('reads the selectors of Solidity and Vyper dispatchers', () => {
    const sels = findSelectors(disassemble(runtimeCode().subarray(0, 0x25)));
    expect(sels).toEqual([
      { selector: 'a9059cbb', entry: 0x21, signatures: ['transfer(address,uint256)'] },
      { selector: '12345678', entry: 0x23, signatures: [] },
    ]);
    // Vyper: PUSH4 sel DUP2 XOR PUSH1 next JUMPI, then the function.
    const vy = Uint8Array.from([0x63, 0x70, 0xa0, 0x82, 0x31, 0x81, 0x18, 0x60, 0x10, 0x57, 0x5b, 0x00]);
    expect(findSelectors(disassemble(vy))).toEqual([{ selector: '70a08231', entry: 10, signatures: ['balanceOf(address)'] }]);
  });

  it('lists the constructor, the runtime code, the selector table and the metadata', () => {
    const text = evmListing(analyzeEvm(readEvmInput(creationCode())), { fileName: 'Vault.bin' });
    expect(text).toContain('EVM bytecode listing of Vault.bin');
    expect(text).toMatch(/Creation code: the constructor is bytes 0x0000-0x001b; the runtime code is 90 bytes at 0x001c/);
    expect(text).toMatch(/0x12345678 {2}0x0023 {2}\(not in the bundled list\)/);
    expect(text).toMatch(/000b {2}PUSH4 0xa9059cbb\s+; transfer\(address,uint256\)/);
    expect(text).toMatch(/0018 {2}CODECOPY/);
    expect(text).toContain('solc 0.8.30');
    expect(text).toContain('64 bytes follow the runtime code');
    expect(text).not.toContain('not an opcode');
  });
});

describe('EVM detection', () => {
  it('detects hex-text creation code', async () => {
    const r = await detectBytes(Buffer.from(hexText(creationCode())), 'Vault.bin');
    expect(r.matches[0]?.id).toBe('evm-bytecode');
    expect(r.matches[0]?.details).toMatchObject({
      encoding: 'hex',
      kind: 'creation',
      compiler: 'solc 0.8.30',
      functions: 2,
      knownFunctions: 1,
      constructorArguments: 64,
    });
  });

  it('detects raw runtime code by its prologue, whatever the name', async () => {
    const r = await detectBytes(runtimeCode(), 'blob.dat');
    expect(r.matches[0]?.id).toBe('evm-bytecode');
    expect(r.matches[0]?.details).toMatchObject({ encoding: 'binary', kind: 'runtime' });
  });

  it('leaves other hex text and binaries alone', async () => {
    expect((await detectBytes(Buffer.from('deadbeefcafebabe\n'), 'notes.txt')).matches).toEqual([]);
    expect((await detectBytes(Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90'), 'key.hex')).matches).toEqual([]);
    expect((await detectBytes(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), 'x.bin')).matches).toEqual([]);
  });

  it('does not take zero-filled or sparse data with an EVM extension for code', async () => {
    expect((await detectBytes(new Uint8Array(4096), 'blank.bin')).matches).toEqual([]);
    const sparse = new Uint8Array(4096);
    for (let i = 0; i < sparse.length; i += 64) sparse[i] = 0x5b;
    expect((await detectBytes(sparse, 'sparse.evm')).matches).toEqual([]);
  });

  it('accepts raw code without a prologue when the extension says EVM', async () => {
    // PUSH1 0 CALLDATALOAD PUSH1 0xe0 SHR DUP1 PUSH4 sel EQ PUSH1 0x14 JUMPI PUSH1 0 DUP1 REVERT
    // JUMPDEST PUSH1 1 PUSH1 0 SSTORE STOP
    const code = Uint8Array.from([
      0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x80, 0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x14, 0x60, 0x14, 0x57,
      0x60, 0x00, 0x80, 0xfd, 0x5b, 0x60, 0x01, 0x60, 0x00, 0x55, 0x00,
    ]);
    const r = await detectBytes(code, 'token.evm');
    expect(r.matches[0]?.id).toBe('evm-bytecode');
    expect(r.matches[0]?.confidence).toBe(0.6);
  });
});

describe('EVM handlers', () => {
  it('the listing handler writes the disassembly and the runtime code', async () => {
    const root = await tempDir();
    const h = harness(root, [new EvmHeimdallHandler(), new EvmListingHandler()]);
    const file = await writeFile(root, 'Vault.bin', hexText(creationCode(), ''));
    const r = await h.dispatcher.decompile(file);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.attempts.map((a) => `${a.handlerId}:${a.outcome}`)).toEqual(['evm-heimdall:unavailable', 'evm-listing:ok']);
    expect(r.entry.record.primary).toBe('Vault.disassembly.txt');
    expect(await fs.readFile(path.join(r.entry.outputDir, 'Vault.disassembly.txt'), 'utf8')).toContain('transfer(address,uint256)');
    expect(await fs.readFile(path.join(r.entry.outputDir, 'Vault.runtime.hex'), 'utf8')).toBe(`0x${toHex(runtimeCode())}\n`);
  });
});
