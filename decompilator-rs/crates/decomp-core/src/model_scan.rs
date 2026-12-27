//! Static inspection for ML model weights and Python Pickle streams.
//!
//! Parses GGUF headers, Safetensors JSON headers, and walks Python Pickle
//! opcodes statically without executing anything. Flags high-severity findings
//! when a Pickle stream references dangerous callables (`os.system`,
//! `subprocess.*`, `builtins.eval`, etc.).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::coverage::{Coverage, Finding, FindingSeverity, Limitation};

/// Maximum Safetensors JSON header length accepted (100 MiB).
const MAX_SAFETENSORS_HEADER_BYTES: u64 = 100 * 1024 * 1024;
/// Default maximum Pickle opcodes inspected by [`inspect_model_bytes`].
const DEFAULT_PICKLE_MAX_OPS: usize = 50_000;
/// Maximum string stack depth tracked while resolving `STACK_GLOBAL`.
const MAX_PICKLE_STACK: usize = 1024;
/// Maximum memo entries retained while resolving `STACK_GLOBAL`.
const MAX_PICKLE_MEMO: usize = 2048;
/// Maximum string byte length captured onto the static Pickle stack.
const MAX_CAPTURED_STR_BYTES: usize = 512;

/// ML model or serialization container family.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelKind {
    /// GGML Unified Format (`.gguf`).
    Gguf,
    /// Hugging Face Safetensors format (`.safetensors`).
    Safetensors,
    /// Python Pickle serialization stream (`.pkl`, `.pt`, `.pth`, `.bin`).
    Pickle,
}

/// Static header and safety report for an ML model or Pickle stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelReport {
    /// Detected model/serialization kind.
    pub kind: ModelKind,
    /// Format version (GGUF version or Pickle protocol version), if known.
    pub version: Option<u32>,
    /// Number of declared tensors, if applicable.
    pub tensor_count: Option<u64>,
    /// Number of declared metadata entries, if applicable.
    pub metadata_count: Option<u64>,
    /// Fully qualified Python globals (`module.name`) observed in a Pickle stream.
    pub pickle_globals: Vec<String>,
    /// Honest coverage status for this inspection.
    pub coverage: Coverage,
    /// Security and structural findings discovered during inspection.
    pub findings: Vec<Finding>,
    /// Explicit limitations encountered while parsing the provided bytes.
    pub limitations: Vec<Limitation>,
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    let end = offset.checked_add(2)?;
    let arr: [u8; 2] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u16::from_le_bytes(arr))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    let arr: [u8; 4] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u32::from_le_bytes(arr))
}

fn read_u64_le(bytes: &[u8], offset: usize) -> Option<u64> {
    let end = offset.checked_add(8)?;
    let arr: [u8; 8] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u64::from_le_bytes(arr))
}

/// Inspects raw bytes for GGUF, Safetensors, or Python Pickle (protocols 2..=5).
#[must_use]
pub fn inspect_model_bytes(bytes: &[u8]) -> Option<ModelReport> {
    if bytes.get(0..4) == Some(b"GGUF") {
        return Some(parse_gguf(bytes));
    }
    if let Some(proto) = bytes.get(1).copied()
        && bytes.first().copied() == Some(0x80)
        && (2..=5).contains(&proto)
    {
        return Some(scan_pickle_opcodes(bytes, DEFAULT_PICKLE_MAX_OPS));
    }
    if let Some(report) = try_parse_safetensors(bytes) {
        return Some(report);
    }
    None
}

fn parse_gguf(bytes: &[u8]) -> ModelReport {
    let mut findings = Vec::new();
    let mut limitations = Vec::new();

    let (Some(version), Some(tensor_count), Some(metadata_count)) = (
        read_u32_le(bytes, 4),
        read_u64_le(bytes, 8),
        read_u64_le(bytes, 16),
    ) else {
        limitations.push(Limitation::new(
            "truncated_gguf_header",
            "GGUF magic found, but buffer is shorter than the 24-byte GGUF header.",
        ));
        return ModelReport {
            kind: ModelKind::Gguf,
            version: read_u32_le(bytes, 4),
            tensor_count: None,
            metadata_count: None,
            pickle_globals: Vec::new(),
            coverage: Coverage::Partial,
            findings,
            limitations,
        };
    };

    if !(1..=10).contains(&version) {
        findings.push(Finding::new(
            FindingSeverity::Warning,
            "unexpected_gguf_version",
            format!("GGUF declares unusual format version {version}."),
            Some("offset:0x4".to_string()),
        ));
    }

    ModelReport {
        kind: ModelKind::Gguf,
        version: Some(version),
        tensor_count: Some(tensor_count),
        metadata_count: Some(metadata_count),
        pickle_globals: Vec::new(),
        coverage: Coverage::Complete,
        findings,
        limitations,
    }
}

fn try_parse_safetensors(bytes: &[u8]) -> Option<ModelReport> {
    let header_len = read_u64_le(bytes, 0)?;
    if !(2..=MAX_SAFETENSORS_HEADER_BYTES).contains(&header_len) {
        return None;
    }
    // Safetensors JSON header must begin with '{' (after optional ASCII whitespace).
    let rest = bytes.get(8..)?;
    let first_non_ws = rest.iter().copied().find(|b| !b.is_ascii_whitespace())?;
    if first_non_ws != b'{' {
        return None;
    }

    let header_len_usize = usize::try_from(header_len).ok()?;
    let header_end = 8usize.checked_add(header_len_usize)?;

    if let Some(json_slice) = bytes.get(8..header_end) {
        let value: Value = serde_json::from_slice(json_slice).ok()?;
        let map = value.as_object()?;

        // Require structural Safetensors evidence so arbitrary length-prefixed JSON does not match.
        let mut tensor_count: u64 = 0;
        let mut metadata_count: u64 = 0;
        let mut saw_valid_tensor = false;
        let mut saw_metadata = false;

        for (key, val) in map {
            if key == "__metadata__" {
                if let Some(meta_obj) = val.as_object() {
                    saw_metadata = true;
                    metadata_count = u64::try_from(meta_obj.len()).unwrap_or(u64::MAX);
                } else {
                    return None;
                }
            } else if let Some(entry) = val.as_object()
                && entry.contains_key("dtype")
                && entry.contains_key("shape")
                && entry.contains_key("data_offsets")
            {
                saw_valid_tensor = true;
                tensor_count = tensor_count.saturating_add(1);
            } else {
                return None;
            }
        }

        if !saw_valid_tensor && !saw_metadata && !map.is_empty() {
            return None;
        }

        return Some(ModelReport {
            kind: ModelKind::Safetensors,
            version: None,
            tensor_count: Some(tensor_count),
            metadata_count: Some(metadata_count),
            pickle_globals: Vec::new(),
            coverage: Coverage::Complete,
            findings: Vec::new(),
            limitations: Vec::new(),
        });
    }

    // Partial head slice: confirm valid UTF-8 prefix containing Safetensors schema keys.
    let prefix = std::str::from_utf8(rest).ok()?;
    if prefix.contains("\"dtype\"")
        && (prefix.contains("\"shape\"") || prefix.contains("\"data_offsets\""))
    {
        return Some(ModelReport {
            kind: ModelKind::Safetensors,
            version: None,
            tensor_count: None,
            metadata_count: None,
            pickle_globals: Vec::new(),
            coverage: Coverage::Partial,
            findings: Vec::new(),
            limitations: vec![Limitation::new(
                "truncated_safetensors_header",
                format!(
                    "Safetensors JSON header declares {header_len} bytes, exceeding inspected slice."
                ),
            )],
        });
    }

    None
}

/// Statically walks a Python Pickle opcode stream up to `max_ops` without executing anything.
///
/// Extracts `GLOBAL`, `INST`, and `STACK_GLOBAL` references and emits
/// [`FindingSeverity::High`] findings for known code-execution callables.
#[must_use]
pub fn scan_pickle_opcodes(bytes: &[u8], max_ops: usize) -> ModelReport {
    let mut version: Option<u32> = None;
    let mut pickle_globals: Vec<String> = Vec::new();
    let mut findings: Vec<Finding> = Vec::new();
    let mut limitations: Vec<Limitation> = Vec::new();
    let mut coverage = Coverage::Complete;

    let mut stack: Vec<Option<String>> = Vec::new();
    let mut memo: BTreeMap<u64, Option<String>> = BTreeMap::new();
    let mut next_memo_id: u64 = 0;

    let mut cursor: usize = 0;
    let mut ops_seen: usize = 0;
    let mut saw_stop = false;

    while let Some(&op) = bytes.get(cursor) {
        if ops_seen >= max_ops {
            coverage = Coverage::Partial;
            limitations.push(Limitation::new(
                "pickle_op_limit",
                format!("Stopped static Pickle scan after reaching max_ops ({max_ops})."),
            ));
            break;
        }
        let op_offset = cursor;
        cursor = match cursor.checked_add(1) {
            Some(next) => next,
            None => {
                coverage = Coverage::Partial;
                break;
            }
        };
        ops_seen += 1;

        match op {
            // STOP '.'
            0x2E => {
                saw_stop = true;
                break;
            }
            // PROTO (1-byte version)
            0x80 => {
                let Some(&proto) = bytes.get(cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                version = Some(u32::from(proto));
                cursor += 1;
            }
            // FRAME (8-byte framing header, does not alter stack)
            0x95 => {
                if read_u64_le(bytes, cursor).is_none() {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                }
                cursor += 8;
            }
            // GLOBAL 'c' / INST 'i' (two newline-terminated strings: module\nname\n)
            0x63 | 0x69 => {
                let Some((module, next1)) = read_line(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some((name, next2)) = read_line(bytes, next1) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor = next2;
                record_global(
                    &module,
                    &name,
                    op_offset,
                    &mut pickle_globals,
                    &mut findings,
                );
                push_stack(&mut stack, None);
            }
            // STACK_GLOBAL (pops name, then module)
            0x93 => {
                let name = stack.pop().flatten();
                let module = stack.pop().flatten();
                if let (Some(m), Some(n)) = (module, name) {
                    record_global(&m, &n, op_offset, &mut pickle_globals, &mut findings);
                }
                push_stack(&mut stack, None);
            }
            // SHORT_BINUNICODE (0x8C) / SHORT_BINSTRING ('U' = 0x55): 1-byte length + bytes
            0x8C | 0x55 => {
                let Some(&len_b) = bytes.get(cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let len = usize::from(len_b);
                let Some(start) = cursor.checked_add(1) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(end) = start.checked_add(len) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(raw) = bytes.get(start..end) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor = end;
                let captured = if raw.len() <= MAX_CAPTURED_STR_BYTES {
                    Some(String::from_utf8_lossy(raw).into_owned())
                } else {
                    None
                };
                push_stack(&mut stack, captured);
            }
            // BINUNICODE ('X' = 0x58) / BINSTRING ('T' = 0x54): 4-byte LE length + bytes
            0x58 | 0x54 => {
                let Some(len_u32) = read_u32_le(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Ok(len) = usize::try_from(len_u32) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(start) = cursor.checked_add(4) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(end) = start.checked_add(len) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(raw) = bytes.get(start..end) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor = end;
                let captured = if raw.len() <= MAX_CAPTURED_STR_BYTES {
                    Some(String::from_utf8_lossy(raw).into_owned())
                } else {
                    None
                };
                push_stack(&mut stack, captured);
            }
            // BINUNICODE8 (0x8D): 8-byte LE length + UTF-8 bytes
            0x8D => {
                let Some(len_u64) = read_u64_le(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Ok(len) = usize::try_from(len_u64) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(start) = cursor.checked_add(8) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(end) = start.checked_add(len) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(raw) = bytes.get(start..end) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor = end;
                let captured = if raw.len() <= MAX_CAPTURED_STR_BYTES {
                    Some(String::from_utf8_lossy(raw).into_owned())
                } else {
                    None
                };
                push_stack(&mut stack, captured);
            }
            // STRING ('S' = 0x53) / UNICODE ('V' = 0x56): newline-terminated
            0x53 | 0x56 => {
                let Some((line, next)) = read_line(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor = next;
                let unquoted = if op == 0x53 {
                    strip_pickle_quotes(&line).to_string()
                } else {
                    line
                };
                let captured = if unquoted.len() <= MAX_CAPTURED_STR_BYTES {
                    Some(unquoted)
                } else {
                    None
                };
                push_stack(&mut stack, captured);
            }
            // SHORT_BINBYTES ('C' = 0x43) / LONG1 (0x8A): 1-byte length + bytes
            0x43 | 0x8A => {
                let Some(&len_b) = bytes.get(cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(end) = cursor.checked_add(1).and_then(|s| s.checked_add(usize::from(len_b)))
                else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                if bytes.get(cursor..end).is_none() {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                }
                cursor = end;
                push_stack(&mut stack, None);
            }
            // BINBYTES ('B' = 0x42) / LONG4 (0x8B): 4-byte LE length + bytes
            0x42 | 0x8B => {
                let Some(len_u32) = read_u32_le(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Ok(len) = usize::try_from(len_u32) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(end) = cursor.checked_add(4).and_then(|s| s.checked_add(len)) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                if bytes.get(cursor..end).is_none() {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                }
                cursor = end;
                push_stack(&mut stack, None);
            }
            // BINBYTES8 (0x8E) / BYTEARRAY8 (0x96): 8-byte LE length + bytes
            0x8E | 0x96 => {
                let Some(len_u64) = read_u64_le(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Ok(len) = usize::try_from(len_u64) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                let Some(end) = cursor.checked_add(8).and_then(|s| s.checked_add(len)) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                if bytes.get(cursor..end).is_none() {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                }
                cursor = end;
                push_stack(&mut stack, None);
            }
            // MEMOIZE (0x94): stores top of stack without popping
            0x94 => {
                if memo.len() < MAX_PICKLE_MEMO {
                    let top = stack.last().cloned().flatten();
                    memo.insert(next_memo_id, top);
                }
                next_memo_id = next_memo_id.saturating_add(1);
            }
            // BINPUT ('q' = 0x71): 1-byte memo index, peeks top
            0x71 => {
                let Some(&idx) = bytes.get(cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor += 1;
                if memo.len() < MAX_PICKLE_MEMO {
                    let top = stack.last().cloned().flatten();
                    memo.insert(u64::from(idx), top);
                }
            }
            // LONG_BINPUT ('r' = 0x72): 4-byte LE memo index, peeks top
            0x72 => {
                let Some(idx) = read_u32_le(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor += 4;
                if memo.len() < MAX_PICKLE_MEMO {
                    let top = stack.last().cloned().flatten();
                    memo.insert(u64::from(idx), top);
                }
            }
            // PUT ('p' = 0x70): line memo index, peeks top
            0x70 => {
                let Some((line, next)) = read_line(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor = next;
                if let Ok(idx) = line.parse::<u64>()
                    && memo.len() < MAX_PICKLE_MEMO
                {
                    let top = stack.last().cloned().flatten();
                    memo.insert(idx, top);
                }
            }
            // BINGET ('h' = 0x68): 1-byte memo index, pushes memo value
            0x68 => {
                let Some(&idx) = bytes.get(cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor += 1;
                let val = memo.get(&u64::from(idx)).cloned().flatten();
                push_stack(&mut stack, val);
            }
            // LONG_BINGET ('j' = 0x6A): 4-byte LE memo index, pushes memo value
            0x6A => {
                let Some(idx) = read_u32_le(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor += 4;
                let val = memo.get(&u64::from(idx)).cloned().flatten();
                push_stack(&mut stack, val);
            }
            // GET ('g' = 0x67): line memo index, pushes memo value
            0x67 => {
                let Some((line, next)) = read_line(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor = next;
                let val = line
                    .parse::<u64>()
                    .ok()
                    .and_then(|idx| memo.get(&idx).cloned().flatten());
                push_stack(&mut stack, val);
            }
            // 1-byte operand opcodes: BININT1 ('K'), EXT1 (0x82)
            0x4B | 0x82 => {
                if bytes.get(cursor).is_none() {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                }
                cursor += 1;
                if op == 0x82 {
                    findings.push(Finding::new(
                        FindingSeverity::Warning,
                        "pickle_ext_registry",
                        "Pickle uses EXT1 extension registry lookup.",
                        Some(format!("offset:0x{op_offset:x}")),
                    ));
                }
                push_stack(&mut stack, None);
            }
            // 2-byte operand opcodes: BININT2 ('M'), EXT2 (0x83)
            0x4D | 0x83 => {
                if read_u16_le(bytes, cursor).is_none() {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                }
                cursor += 2;
                if op == 0x83 {
                    findings.push(Finding::new(
                        FindingSeverity::Warning,
                        "pickle_ext_registry",
                        "Pickle uses EXT2 extension registry lookup.",
                        Some(format!("offset:0x{op_offset:x}")),
                    ));
                }
                push_stack(&mut stack, None);
            }
            // 4-byte operand opcodes: BININT ('J'), EXT4 (0x84)
            0x4A | 0x84 => {
                if read_u32_le(bytes, cursor).is_none() {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                }
                cursor += 4;
                if op == 0x84 {
                    findings.push(Finding::new(
                        FindingSeverity::Warning,
                        "pickle_ext_registry",
                        "Pickle uses EXT4 extension registry lookup.",
                        Some(format!("offset:0x{op_offset:x}")),
                    ));
                }
                push_stack(&mut stack, None);
            }
            // 8-byte operand opcode: BINFLOAT ('G' = 0x47)
            0x47 => {
                if read_u64_le(bytes, cursor).is_none() {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                }
                cursor += 8;
                push_stack(&mut stack, None);
            }
            // Line-terminated scalar opcodes: FLOAT ('F'), INT ('I'), LONG ('L'), PERSID ('P')
            0x46 | 0x49 | 0x4C | 0x50 => {
                let Some((_, next)) = read_line(bytes, cursor) else {
                    mark_truncated(&mut coverage, &mut limitations, op_offset);
                    break;
                };
                cursor = next;
                push_stack(&mut stack, None);
            }
            // DUP ('2' = 0x32)
            0x32 => {
                let top = stack.last().cloned().flatten();
                push_stack(&mut stack, top);
            }
            // POP ('0' = 0x30)
            0x30 => {
                let _ = stack.pop();
            }
            // Zero-arg opcodes pushing a non-string value
            0x28 | 0x4E | 0x29 | 0x5D | 0x7D | 0x88 | 0x89 | 0x8F | 0x97 => {
                // MARK, NONE, EMPTY_TUPLE, EMPTY_LIST, EMPTY_DICT, NEWTRUE, NEWFALSE, EMPTY_SET, NEXT_BUFFER
                push_stack(&mut stack, None);
            }
            // Zero-arg stack-mutating opcodes (approximate stack conservatively)
            0x31 | 0x51 | 0x52 | 0x61 | 0x62 | 0x64 | 0x65 | 0x6C | 0x6F | 0x73 | 0x74 | 0x75
            | 0x81 | 0x85 | 0x86 | 0x87 | 0x90 | 0x91 | 0x92 | 0x98 => {
                // POP_MARK, BINPERSID, REDUCE, APPEND, BUILD, DICT, APPENDS, LIST, OBJ,
                // SETITEM, TUPLE, SETITEMS, NEWOBJ, TUPLE1/2/3, ADDITEMS, FROZENSET,
                // NEWOBJ_EX, READONLY_BUFFER
                match op {
                    0x52 | 0x81 | 0x62 => {
                        // REDUCE / NEWOBJ / BUILD: pop 2, push 1
                        let _ = stack.pop();
                        let _ = stack.pop();
                        push_stack(&mut stack, None);
                    }
                    0x92 => {
                        // NEWOBJ_EX: pop 3, push 1
                        let _ = stack.pop();
                        let _ = stack.pop();
                        let _ = stack.pop();
                        push_stack(&mut stack, None);
                    }
                    0x85 => {
                        // TUPLE1: pop 1, push 1
                        let _ = stack.pop();
                        push_stack(&mut stack, None);
                    }
                    0x86 => {
                        // TUPLE2: pop 2, push 1
                        let _ = stack.pop();
                        let _ = stack.pop();
                        push_stack(&mut stack, None);
                    }
                    0x87 => {
                        // TUPLE3: pop 3, push 1
                        let _ = stack.pop();
                        let _ = stack.pop();
                        let _ = stack.pop();
                        push_stack(&mut stack, None);
                    }
                    0x61 => {
                        // APPEND: pop 1
                        let _ = stack.pop();
                    }
                    0x73 => {
                        // SETITEM: pop 2
                        let _ = stack.pop();
                        let _ = stack.pop();
                    }
                    _ => {}
                }
            }
            unknown => {
                coverage = Coverage::Partial;
                limitations.push(Limitation::new(
                    "unknown_pickle_opcode",
                    format!("Encountered unrecognized Pickle opcode 0x{unknown:02x} at offset 0x{op_offset:x}."),
                ));
                break;
            }
        }
    }

    if !saw_stop && coverage == Coverage::Complete {
        coverage = Coverage::Partial;
        limitations.push(Limitation::new(
            "missing_pickle_stop",
            "Pickle stream ended before reaching a STOP ('.') opcode.",
        ));
    }

    ModelReport {
        kind: ModelKind::Pickle,
        version,
        tensor_count: None,
        metadata_count: None,
        pickle_globals,
        coverage,
        findings,
        limitations,
    }
}

fn mark_truncated(coverage: &mut Coverage, limitations: &mut Vec<Limitation>, offset: usize) {
    *coverage = Coverage::Partial;
    limitations.push(Limitation::new(
        "truncated_pickle_stream",
        format!("Pickle operand truncated at offset 0x{offset:x}."),
    ));
}

fn push_stack(stack: &mut Vec<Option<String>>, val: Option<String>) {
    if stack.len() >= MAX_PICKLE_STACK {
        stack.remove(0);
    }
    stack.push(val);
}

fn read_line(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    let slice = bytes.get(start..)?;
    let nl_rel = slice.iter().position(|&b| b == b'\n')?;
    let line_raw = slice.get(..nl_rel)?;
    let trimmed = line_raw.strip_suffix(b"\r").unwrap_or(line_raw);
    let text = String::from_utf8_lossy(trimmed).into_owned();
    let next = start.checked_add(nl_rel)?.checked_add(1)?;
    Some((text, next))
}

fn strip_pickle_quotes(s: &str) -> &str {
    if let Some(inner) = s.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')) {
        return inner;
    }
    if let Some(inner) = s.strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
        return inner;
    }
    s
}

fn record_global(
    module: &str,
    name: &str,
    offset: usize,
    pickle_globals: &mut Vec<String>,
    findings: &mut Vec<Finding>,
) {
    let qualified = format!("{module}.{name}");
    if !pickle_globals.iter().any(|g| g == &qualified) {
        pickle_globals.push(qualified.clone());
    }
    if is_dangerous_pickle_global(module, name) {
        findings.push(Finding::new(
            FindingSeverity::High,
            "pickle_dangerous_global",
            format!("Pickle stream references dangerous callable '{qualified}'."),
            Some(format!("offset:0x{offset:x}")),
        ));
    }
}

fn is_dangerous_pickle_global(module: &str, name: &str) -> bool {
    match module {
        "os" | "posix" | "nt" => matches!(
            name,
            "system"
                | "popen"
                | "execl"
                | "execle"
                | "execlp"
                | "execlpe"
                | "execv"
                | "execve"
                | "execvp"
                | "execvpe"
                | "spawnl"
                | "spawnle"
                | "spawnlp"
                | "spawnlpe"
                | "spawnv"
                | "spawnve"
                | "spawnvp"
                | "spawnvpe"
                | "startfile"
        ),
        "subprocess" | "commands" | "webbrowser" | "runpy" => true,
        "builtins" | "__builtin__" => {
            matches!(name, "eval" | "exec" | "__import__" | "compile" | "getattr")
        }
        "pty" => name == "spawn",
        "importlib" => name == "import_module",
        "shutil" => name == "rmtree",
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gguf_header() {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"GGUF");
        buf.extend_from_slice(&3u32.to_le_bytes());
        buf.extend_from_slice(&42u64.to_le_bytes());
        buf.extend_from_slice(&17u64.to_le_bytes());

        let rep = inspect_model_bytes(&buf);
        assert!(rep.is_some());
        if let Some(r) = rep {
            assert_eq!(r.kind, ModelKind::Gguf);
            assert_eq!(r.version, Some(3));
            assert_eq!(r.tensor_count, Some(42));
            assert_eq!(r.metadata_count, Some(17));
            assert_eq!(r.coverage, Coverage::Complete);
        }
    }

    #[test]
    fn parses_safetensors_header() {
        let json = br#"{"__metadata__":{"format":"pt","author":"test"},"weight":{"dtype":"F16","shape":[2,2],"data_offsets":[0,8]}}"#;
        let mut buf = Vec::new();
        let len_u64 = u64::try_from(json.len()).unwrap_or(0);
        buf.extend_from_slice(&len_u64.to_le_bytes());
        buf.extend_from_slice(json);
        buf.extend_from_slice(&[0u8; 8]);

        let rep = inspect_model_bytes(&buf);
        assert!(rep.is_some());
        if let Some(r) = rep {
            assert_eq!(r.kind, ModelKind::Safetensors);
            assert_eq!(r.tensor_count, Some(1));
            assert_eq!(r.metadata_count, Some(2));
            assert_eq!(r.coverage, Coverage::Complete);
        }
    }

    #[test]
    fn scans_pickle_global_and_stack_global_for_rce() {
        // Protocol 4: PROTO 4, SHORT_BINUNICODE "os", MEMOIZE, SHORT_BINUNICODE "system",
        // MEMOIZE, STACK_GLOBAL, SHORT_BINUNICODE "id", TUPLE1, REDUCE, STOP
        let mut pkl = Vec::new();
        pkl.extend_from_slice(&[0x80, 0x04]); // PROTO 4
        pkl.extend_from_slice(&[0x8C, 2, b'o', b's', 0x94]); // "os", MEMOIZE
        pkl.extend_from_slice(&[0x8C, 6, b's', b'y', b's', b't', b'e', b'm', 0x94]); // "system", MEMOIZE
        pkl.push(0x93); // STACK_GLOBAL
        pkl.extend_from_slice(&[0x8C, 2, b'i', b'd', 0x85, 0x52, 0x2E]); // "id", TUPLE1, REDUCE, STOP

        let rep = inspect_model_bytes(&pkl);
        assert!(rep.is_some());
        if let Some(r) = rep {
            assert_eq!(r.kind, ModelKind::Pickle);
            assert_eq!(r.version, Some(4));
            assert_eq!(r.coverage, Coverage::Complete);
            assert_eq!(r.pickle_globals, vec!["os.system".to_string()]);
            assert!(
                r.findings
                    .iter()
                    .any(|f| f.severity == FindingSeverity::High && f.code == "pickle_dangerous_global")
            );
        }

        // Protocol 0 GLOBAL 'c' + builtins.eval
        let p0 = b"cbuiltins\neval\n(S'1+1'\ntR.";
        let r0 = scan_pickle_opcodes(p0, 100);
        assert_eq!(r0.coverage, Coverage::Complete);
        assert_eq!(r0.pickle_globals, vec!["builtins.eval".to_string()]);
        assert!(
            r0.findings
                .iter()
                .any(|f| f.severity == FindingSeverity::High)
        );
    }

    #[test]
    fn respects_max_ops_cap_in_pickle_scan() {
        let pkl = [0x80, 0x04, 0x4E, 0x4E, 0x4E, 0x4E, 0x2E];
        let rep = scan_pickle_opcodes(&pkl, 2);
        assert_eq!(rep.coverage, Coverage::Partial);
        assert!(rep.limitations.iter().any(|l| l.code == "pickle_op_limit"));
    }
}
