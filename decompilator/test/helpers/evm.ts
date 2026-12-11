/**
 * A hand-assembled contract for the EVM unit tests: a constructor that returns the
 * runtime code with CODECOPY/RETURN (as solc writes it), a dispatcher with one known
 * and one unknown selector, Solidity's CBOR metadata trailer, and constructor arguments.
 */

/** Runtime code: dispatcher for transfer(address,uint256) (0xa9059cbb) and 0x12345678. */
export function runtimeCode(): Uint8Array {
  const code = [
    0x60, 0x80, 0x60, 0x40, 0x52, // 0x00 PUSH1 0x80 PUSH1 0x40 MSTORE
    0x5f, 0x35, 0x60, 0xe0, 0x1c, // 0x05 PUSH0 CALLDATALOAD PUSH1 0xe0 SHR
    0x80, 0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x14, 0x60, 0x21, 0x57, // 0x0a DUP1 PUSH4 a9059cbb EQ PUSH1 0x21 JUMPI
    0x63, 0x12, 0x34, 0x56, 0x78, 0x81, 0x14, 0x60, 0x23, 0x57, // 0x14 PUSH4 12345678 DUP2 EQ PUSH1 0x23 JUMPI
    0x5f, 0x5f, 0xfd, // 0x1e PUSH0 PUSH0 REVERT
    0x5b, 0x00, // 0x21 JUMPDEST STOP
    0x5b, 0x00, // 0x23 JUMPDEST STOP
  ];
  return Uint8Array.from([...code, ...metadata()]);
}

/** {"ipfs": 0x1220 + 32 bytes, "solc": 0.8.30} and its length, as solc appends it. */
export function metadata(): number[] {
  const cbor = [
    0xa2,
    0x64, ...Buffer.from('ipfs'), 0x58, 0x22, 0x12, 0x20, ...new Array<number>(32).fill(0x11),
    0x64, ...Buffer.from('solc'), 0x43, 0x00, 0x08, 0x1e,
  ];
  return [...cbor, cbor.length >> 8, cbor.length & 0xff];
}

/** Constructor (28 bytes) + runtime + 64 bytes of constructor arguments. */
export function creationCode(): Uint8Array {
  const runtime = runtimeCode();
  const ctor = [
    0x60, 0x80, 0x60, 0x40, 0x52, // 0x00 PUSH1 0x80 PUSH1 0x40 MSTORE
    0x34, 0x80, 0x15, 0x60, 0x0e, 0x57, // 0x05 CALLVALUE DUP1 ISZERO PUSH1 0x0e JUMPI
    0x5f, 0x80, 0xfd, // 0x0b PUSH0 DUP1 REVERT
    0x5b, 0x50, // 0x0e JUMPDEST POP
    0x61, runtime.length >> 8, runtime.length & 0xff, // 0x10 PUSH2 size
    0x80, // 0x13 DUP1
    0x61, 0x00, 0x1c, // 0x14 PUSH2 0x001c
    0x5f, 0x39, 0x5f, 0xf3, 0xfe, // 0x17 PUSH0 CODECOPY PUSH0 RETURN INVALID
  ];
  const args = new Array<number>(64).fill(0);
  args[31] = 0x2a;
  args[63] = 0x07;
  return Uint8Array.from([...ctor, ...runtime, ...args]);
}

export function hexText(b: Uint8Array, prefix = '0x'): string {
  return `${prefix}${Buffer.from(b).toString('hex')}\n`;
}
