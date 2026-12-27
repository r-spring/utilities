//! Static parsers for containers, runtimes, and structured binary headers.
//!
//! Covers Electron fuse blocks, Chrome CRX2/CRX3 headers, Electron ASAR headers
//! (with [`SafeRelPath`] validation), Godot PCK archives (formats 1..=4),
//! SQLite 3 database headers, and standalone JS runtime trailers (Bun, Deno,
//! Node.js SEA). All parsing is strictly bounds-checked and zero-I/O.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::coverage::{Coverage, Finding, FindingSeverity, Limitation};
use crate::safe_path::SafeRelPath;

/// 32-byte ASCII sentinel preceding an Electron fuse configuration block.
const ELECTRON_FUSE_SENTINEL: &[u8] = b"dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";

/// Known Electron fuse names indexed by position in the v1 fuse wire format.
const ELECTRON_FUSE_NAMES: &[&str] = &[
    "RunAsNode",
    "EnableCookieEncryption",
    "EnableNodeOptionsEnvironmentVariable",
    "EnableNodeCliInspectArguments",
    "EnableEmbeddedAsarIntegrityValidation",
    "OnlyLoadAppFromAsar",
    "LoadBrowserProcessSpecificV8Snapshot",
    "GrantFileProtocolExtraPrivileges",
];

/// Maximum JSON header size accepted when parsing an ASAR archive (64 MiB).
const MAX_ASAR_JSON_BYTES: usize = 64 * 1024 * 1024;
/// Maximum directory nesting depth traversed inside an ASAR JSON tree.
const MAX_ASAR_DEPTH: usize = 64;
/// Maximum number of file entries emitted from a single ASAR header.
const MAX_ASAR_ENTRIES: usize = 100_000;
/// Maximum number of file entries parsed from a Godot PCK header.
const MAX_GODOT_PCK_ENTRIES: usize = 100_000;
/// Maximum single entry path byte length accepted inside a Godot PCK table.
const MAX_GODOT_PATH_BYTES: usize = 4096;

/// Parsed Electron fuse block embedded in an Electron binary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ElectronFusesReport {
    /// Byte offset where the 32-byte Electron fuse sentinel begins.
    pub sentinel_offset: usize,
    /// Wire-format fuse schema version byte (typically `1`).
    pub version: u8,
    /// Map of Electron fuse name to enabled (`true`) / disabled (`false`).
    pub fuses: BTreeMap<String, bool>,
    /// Honest coverage status for the fuse inspection.
    pub coverage: Coverage,
    /// Security findings derived from permissive fuse settings.
    pub findings: Vec<Finding>,
    /// Explicit limitations encountered while decoding the fuse block.
    pub limitations: Vec<Limitation>,
}

/// Parsed Chrome extension container (`CRX2` / `CRX3`) header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CrxHeader {
    /// CRX container format version (`2` or `3`).
    pub version: u32,
    /// Byte offset where the embedded ZIP archive begins.
    pub zip_offset: usize,
}

/// A single file entry extracted from an Electron ASAR header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AsarEntry {
    /// Sanitized relative forward-slash path validated by [`SafeRelPath`].
    pub path: String,
    /// Declared file size in bytes.
    pub size: u64,
    /// Byte offset relative to [`AsarHeader::data_offset`], if packed inside the ASAR.
    pub offset: Option<u64>,
    /// True if the file is stored externally in the `.asar.unpacked` sibling directory.
    pub unpacked: bool,
}

/// Parsed Electron ASAR archive header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AsarHeader {
    /// Byte offset in the ASAR file where packed file payloads start.
    pub data_offset: usize,
    /// Flattened list of validated file entries in the archive.
    pub entries: Vec<AsarEntry>,
}

/// A single file entry extracted from a Godot `.pck` archive header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GodotPckEntry {
    /// Entry path stored in the PCK table (NUL padding trimmed).
    pub path: String,
    /// Absolute byte offset of the entry payload within the PCK file.
    pub offset: u64,
    /// Declared byte length of the entry payload.
    pub size: u64,
}

/// Parsed Godot `.pck` resource pack header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GodotPckHeader {
    /// PCK container format version (`1..=4`).
    pub format_version: u32,
    /// Godot engine version string formatted as `major.minor.patch`.
    pub engine_version: String,
    /// File entries listed in the PCK directory table.
    pub entries: Vec<GodotPckEntry>,
}

/// Key metadata fields parsed from the 100-byte SQLite 3 database header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqliteHeaderInfo {
    /// Database page size in bytes (`512..=65_536`).
    pub page_size: u32,
    /// Database text encoding (`"UTF-8"`, `"UTF-16le"`, `"UTF-16be"`, or unknown).
    pub encoding: String,
    /// SQLite schema format number (normally `1..=4`).
    pub schema_format: u32,
    /// Declared database size in pages from the header.
    pub page_count: u32,
}

/// Metadata describing a standalone JavaScript runtime executable marker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StandaloneJsInfo {
    /// Runtime identifier (`"bun"`, `"deno"`, or `"node_sea"`).
    pub runtime: String,
    /// Byte offset within the scanned slice where the marker was found.
    pub marker_offset: usize,
    /// Supporting notes explaining the detected marker.
    pub notes: Vec<String>,
}

/// Searches `haystack` for the first occurrence of `needle` without unchecked indexing.
#[must_use]
pub(crate) fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    if needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    let end = offset.checked_add(2)?;
    let slice = bytes.get(offset..end)?;
    let arr: [u8; 2] = slice.try_into().ok()?;
    Some(u16::from_be_bytes(arr))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    let slice = bytes.get(offset..end)?;
    let arr: [u8; 4] = slice.try_into().ok()?;
    Some(u32::from_le_bytes(arr))
}

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    let slice = bytes.get(offset..end)?;
    let arr: [u8; 4] = slice.try_into().ok()?;
    Some(u32::from_be_bytes(arr))
}

fn read_u64_le(bytes: &[u8], offset: usize) -> Option<u64> {
    let end = offset.checked_add(8)?;
    let slice = bytes.get(offset..end)?;
    let arr: [u8; 8] = slice.try_into().ok()?;
    Some(u64::from_le_bytes(arr))
}

/// Inspects a byte slice for Electron's 32-byte fuse sentinel and decodes fuse flags.
#[must_use]
pub fn inspect_electron_fuses(bytes: &[u8]) -> Option<ElectronFusesReport> {
    let sentinel_offset = find_subslice(bytes, ELECTRON_FUSE_SENTINEL)?;
    let after_sentinel = sentinel_offset.checked_add(ELECTRON_FUSE_SENTINEL.len())?;

    let mut coverage = Coverage::Complete;
    let mut findings = Vec::new();
    let mut limitations = Vec::new();
    let mut fuses = BTreeMap::new();

    let Some(&version) = bytes.get(after_sentinel) else {
        limitations.push(Limitation::new(
            "truncated_electron_fuses",
            "Electron fuse sentinel found, but buffer ended before version byte.",
        ));
        return Some(ElectronFusesReport {
            sentinel_offset,
            version: 0,
            fuses,
            coverage: Coverage::Partial,
            findings,
            limitations,
        });
    };

    let count_offset = after_sentinel.checked_add(1)?;
    let Some(&fuse_count_byte) = bytes.get(count_offset) else {
        limitations.push(Limitation::new(
            "truncated_electron_fuses",
            "Electron fuse sentinel found, but buffer ended before fuse count byte.",
        ));
        return Some(ElectronFusesReport {
            sentinel_offset,
            version,
            fuses,
            coverage: Coverage::Partial,
            findings,
            limitations,
        });
    };

    let fuse_count = usize::from(fuse_count_byte);
    let bits_start = count_offset.checked_add(1)?;

    for idx in 0..fuse_count {
        let Some(pos) = bits_start.checked_add(idx) else {
            coverage = Coverage::Partial;
            break;
        };
        let Some(&flag_byte) = bytes.get(pos) else {
            coverage = Coverage::Partial;
            limitations.push(Limitation::new(
                "truncated_electron_fuses",
                format!("Electron fuse table truncated at fuse index {idx} of {fuse_count}."),
            ));
            break;
        };

        let name = match ELECTRON_FUSE_NAMES.get(idx) {
            Some(&known) => known.to_string(),
            None => format!("Fuse{idx}"),
        };

        match flag_byte {
            b'1' => {
                fuses.insert(name, true);
            }
            b'0' => {
                fuses.insert(name, false);
            }
            b'r' => {
                limitations.push(Limitation::new(
                    "electron_fuse_removed",
                    format!("Fuse {name} is marked removed ('r') in this Electron build."),
                ));
            }
            other => {
                coverage = Coverage::Partial;
                limitations.push(Limitation::new(
                    "electron_fuse_unknown_state",
                    format!("Fuse {name} had unexpected state byte 0x{other:02x}."),
                ));
            }
        }
    }

    let loc = Some(format!("offset:0x{sentinel_offset:x}"));
    if fuses.get("RunAsNode").copied() == Some(true) {
        findings.push(Finding::new(
            FindingSeverity::Warning,
            "electron_fuse_run_as_node",
            "Electron RunAsNode fuse is enabled (allows arbitrary Node execution via ELECTRON_RUN_AS_NODE).",
            loc.clone(),
        ));
    }
    if fuses.get("EnableNodeCliInspectArguments").copied() == Some(true) {
        findings.push(Finding::new(
            FindingSeverity::Warning,
            "electron_fuse_cli_inspect",
            "Electron EnableNodeCliInspectArguments fuse is enabled (allows --inspect debugging).",
            loc.clone(),
        ));
    }
    if fuses.get("EnableNodeOptionsEnvironmentVariable").copied() == Some(true) {
        findings.push(Finding::new(
            FindingSeverity::Warning,
            "electron_fuse_node_options",
            "Electron EnableNodeOptionsEnvironmentVariable fuse is enabled.",
            loc.clone(),
        ));
    }
    if fuses.get("OnlyLoadAppFromAsar").copied() == Some(false) {
        findings.push(Finding::new(
            FindingSeverity::Info,
            "electron_fuse_not_only_asar",
            "Electron OnlyLoadAppFromAsar fuse is disabled.",
            loc,
        ));
    }

    Some(ElectronFusesReport {
        sentinel_offset,
        version,
        fuses,
        coverage,
        findings,
        limitations,
    })
}

/// Parses a Chrome extension (`CRX2` or `CRX3`) header and locates the ZIP payload offset.
///
/// # Errors
/// Returns a descriptive error for differential updates (`CrOD`), invalid magic,
/// unsupported CRX versions, integer overflow, or truncated headers.
pub fn parse_crx_header(bytes: &[u8]) -> Result<CrxHeader, String> {
    let magic = bytes
        .get(0..4)
        .ok_or_else(|| "CRX buffer shorter than 4-byte magic".to_string())?;

    if magic == b"CrOD" {
        return Err(
            "CRX differential update (CrOD) is not a standalone archive and requires the base CRX"
                .to_string(),
        );
    }
    if magic != b"Cr24" {
        return Err("invalid CRX magic (expected 'Cr24')".to_string());
    }

    let version =
        read_u32_le(bytes, 4).ok_or_else(|| "CRX header truncated before version".to_string())?;

    match version {
        2 => {
            let pubkey_len = read_u32_le(bytes, 8)
                .ok_or_else(|| "CRX2 header truncated before public key length".to_string())?;
            let sig_len = read_u32_le(bytes, 12)
                .ok_or_else(|| "CRX2 header truncated before signature length".to_string())?;
            let pubkey_usize = usize::try_from(pubkey_len)
                .map_err(|_| "CRX2 public key length overflows usize".to_string())?;
            let sig_usize = usize::try_from(sig_len)
                .map_err(|_| "CRX2 signature length overflows usize".to_string())?;
            let zip_offset = 16usize
                .checked_add(pubkey_usize)
                .and_then(|v| v.checked_add(sig_usize))
                .ok_or_else(|| "CRX2 header length overflow".to_string())?;
            if zip_offset > bytes.len() {
                return Err(format!(
                    "CRX2 header truncated: requires {zip_offset} bytes, buffer has {}",
                    bytes.len()
                ));
            }
            Ok(CrxHeader {
                version,
                zip_offset,
            })
        }
        3 => {
            let header_size = read_u32_le(bytes, 8)
                .ok_or_else(|| "CRX3 header truncated before header size".to_string())?;
            let header_usize = usize::try_from(header_size)
                .map_err(|_| "CRX3 header size overflows usize".to_string())?;
            let zip_offset = 12usize
                .checked_add(header_usize)
                .ok_or_else(|| "CRX3 header length overflow".to_string())?;
            if zip_offset > bytes.len() {
                return Err(format!(
                    "CRX3 header truncated: requires {zip_offset} bytes, buffer has {}",
                    bytes.len()
                ));
            }
            Ok(CrxHeader {
                version,
                zip_offset,
            })
        }
        other => Err(format!("unsupported CRX version: {other}")),
    }
}

/// Parses an Electron ASAR Chromium-Pickle framed JSON header and validates all paths.
///
/// # Errors
/// Returns an error if the Pickle framing is invalid or truncated, the JSON is
/// malformed, nesting/entry safety caps are exceeded, or any entry path fails
/// [`SafeRelPath`] validation.
pub fn parse_asar_header(bytes: &[u8]) -> Result<AsarHeader, String> {
    if bytes.len() < 16 {
        return Err("ASAR buffer shorter than 16-byte Chromium Pickle header".to_string());
    }

    let size_pickle_payload =
        read_u32_le(bytes, 0).ok_or_else(|| "ASAR truncated at size pickle length".to_string())?;
    if size_pickle_payload != 4 {
        return Err(format!(
            "invalid ASAR size pickle payload length: expected 4, got {size_pickle_payload}"
        ));
    }

    let header_pickle_size =
        read_u32_le(bytes, 4).ok_or_else(|| "ASAR truncated at header pickle size".to_string())?;
    let header_payload_size =
        read_u32_le(bytes, 8).ok_or_else(|| "ASAR truncated at header payload size".to_string())?;
    let json_len_u32 =
        read_u32_le(bytes, 12).ok_or_else(|| "ASAR truncated at JSON string length".to_string())?;

    let header_pickle_usize = usize::try_from(header_pickle_size)
        .map_err(|_| "ASAR header pickle size overflows usize".to_string())?;
    let header_payload_usize = usize::try_from(header_payload_size)
        .map_err(|_| "ASAR header payload size overflows usize".to_string())?;
    let json_len = usize::try_from(json_len_u32)
        .map_err(|_| "ASAR JSON length overflows usize".to_string())?;

    if !(1..=MAX_ASAR_JSON_BYTES).contains(&json_len) {
        return Err(format!(
            "ASAR JSON header size {json_len} out of bounds (1..={MAX_ASAR_JSON_BYTES})"
        ));
    }
    if header_payload_usize < 4 || header_payload_usize.saturating_sub(4) < json_len {
        return Err("ASAR header pickle payload smaller than declared JSON length".to_string());
    }

    let json_end = 16usize
        .checked_add(json_len)
        .ok_or_else(|| "ASAR JSON end offset overflow".to_string())?;
    let data_offset = 8usize
        .checked_add(header_pickle_usize)
        .ok_or_else(|| "ASAR data_offset overflow".to_string())?;

    if data_offset < json_end {
        return Err("ASAR data_offset precedes end of JSON header".to_string());
    }

    let json_slice = bytes.get(16..json_end).ok_or_else(|| {
        format!(
            "ASAR JSON header truncated: requires {json_end} bytes, buffer has {}",
            bytes.len()
        )
    })?;

    let root: Value =
        serde_json::from_slice(json_slice).map_err(|err| format!("invalid ASAR JSON: {err}"))?;
    let files = root
        .get("files")
        .and_then(Value::as_object)
        .ok_or_else(|| "ASAR JSON header missing top-level 'files' object".to_string())?;

    let mut entries = Vec::new();
    walk_asar_dir(files, "", 0, &mut entries)?;

    Ok(AsarHeader {
        data_offset,
        entries,
    })
}

fn walk_asar_dir(
    dir_map: &serde_json::Map<String, Value>,
    prefix: &str,
    depth: usize,
    entries: &mut Vec<AsarEntry>,
) -> Result<(), String> {
    if depth > MAX_ASAR_DEPTH {
        return Err(format!(
            "ASAR directory nesting exceeds maximum depth {MAX_ASAR_DEPTH}"
        ));
    }

    for (name, node) in dir_map {
        let candidate = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let safe = SafeRelPath::parse(&candidate)
            .map_err(|err| format!("unsafe ASAR entry path {candidate:?}: {err:?}"))?;

        let obj = node
            .as_object()
            .ok_or_else(|| format!("ASAR entry {} is not a JSON object", safe.as_str()))?;

        if let Some(sub_files) = obj.get("files").and_then(Value::as_object) {
            walk_asar_dir(sub_files, safe.as_str(), depth + 1, entries)?;
        } else {
            if entries.len() >= MAX_ASAR_ENTRIES {
                return Err(format!(
                    "ASAR entry count exceeds safety cap {MAX_ASAR_ENTRIES}"
                ));
            }
            let size = obj.get("size").and_then(Value::as_u64).unwrap_or(0);
            let unpacked = obj
                .get("unpacked")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let offset = match obj.get("offset") {
                Some(Value::String(s)) => s.parse::<u64>().ok(),
                Some(Value::Number(n)) => n.as_u64(),
                _ => None,
            };
            entries.push(AsarEntry {
                path: safe.as_str().to_string(),
                size,
                offset,
                unpacked,
            });
        }
    }

    Ok(())
}

/// Parses a Godot `.pck` (`GDPC`) header (format versions 1..=4) with bounded entry caps.
///
/// # Errors
/// Returns an error on invalid magic, unsupported format version, encrypted
/// directory flag, truncated header/table, or excessive entry count.
pub fn parse_godot_pck(bytes: &[u8]) -> Result<GodotPckHeader, String> {
    let magic = bytes
        .get(0..4)
        .ok_or_else(|| "Godot PCK buffer shorter than 4-byte magic".to_string())?;
    if magic != b"GDPC" {
        return Err("invalid Godot PCK magic (expected 'GDPC')".to_string());
    }

    let format_version = read_u32_le(bytes, 4)
        .ok_or_else(|| "Godot PCK header truncated at format version".to_string())?;
    if !(1..=4).contains(&format_version) {
        return Err(format!(
            "unsupported Godot PCK format version: {format_version}"
        ));
    }

    let ver_major = read_u32_le(bytes, 8)
        .ok_or_else(|| "Godot PCK header truncated at engine major version".to_string())?;
    let ver_minor = read_u32_le(bytes, 12)
        .ok_or_else(|| "Godot PCK header truncated at engine minor version".to_string())?;
    let ver_patch = read_u32_le(bytes, 16)
        .ok_or_else(|| "Godot PCK header truncated at engine patch version".to_string())?;
    let engine_version = format!("{ver_major}.{ver_minor}.{ver_patch}");

    let (file_base, count_offset, has_entry_flags) = if format_version == 1 {
        // 20-byte prefix + 16 reserved u32s (64 bytes) = 84.
        (0u64, 84usize, false)
    } else {
        let flags = read_u32_le(bytes, 20)
            .ok_or_else(|| "Godot PCK header truncated at flags".to_string())?;
        if (flags & 1) != 0 {
            return Err(
                "Godot PCK directory is encrypted (PACK_DIR_ENCRYPTED flag set)".to_string(),
            );
        }
        let base = read_u64_le(bytes, 24)
            .ok_or_else(|| "Godot PCK header truncated at file_base".to_string())?;
        if format_version >= 3 {
            let dir_offset = read_u64_le(bytes, 32)
                .ok_or_else(|| "Godot PCK header truncated at dir_offset".to_string())?;
            let count_off = if dir_offset != 0 {
                usize::try_from(dir_offset)
                    .map_err(|_| "Godot PCK dir_offset overflows usize".to_string())?
            } else {
                96usize
            };
            (base, count_off, true)
        } else {
            // Format 2: 20 + flags(4) + file_base(8) + 16 reserved u32s(64) = 96.
            (base, 96usize, true)
        }
    };

    let file_count_u32 = read_u32_le(bytes, count_offset)
        .ok_or_else(|| "Godot PCK header truncated at file_count".to_string())?;
    let file_count = usize::try_from(file_count_u32)
        .map_err(|_| "Godot PCK file_count overflows usize".to_string())?;
    if file_count > MAX_GODOT_PCK_ENTRIES {
        return Err(format!(
            "Godot PCK entry count {file_count} exceeds safety cap {MAX_GODOT_PCK_ENTRIES}"
        ));
    }

    let mut cursor = count_offset
        .checked_add(4)
        .ok_or_else(|| "Godot PCK cursor overflow".to_string())?;
    let mut entries = Vec::with_capacity(file_count.min(1024));

    for idx in 0..file_count {
        let path_len_u32 = read_u32_le(bytes, cursor)
            .ok_or_else(|| format!("Godot PCK truncated reading path length at entry {idx}"))?;
        let path_len = usize::try_from(path_len_u32)
            .map_err(|_| format!("Godot PCK path length overflow at entry {idx}"))?;
        if path_len > MAX_GODOT_PATH_BYTES {
            return Err(format!(
                "Godot PCK entry {idx} path length {path_len} exceeds cap {MAX_GODOT_PATH_BYTES}"
            ));
        }

        cursor = cursor
            .checked_add(4)
            .ok_or_else(|| "Godot PCK cursor overflow".to_string())?;
        let path_end = cursor
            .checked_add(path_len)
            .ok_or_else(|| "Godot PCK path end overflow".to_string())?;
        let path_raw = bytes
            .get(cursor..path_end)
            .ok_or_else(|| format!("Godot PCK truncated reading path bytes at entry {idx}"))?;
        let trimmed = match path_raw.iter().position(|&b| b == 0) {
            Some(nul_pos) => path_raw.get(..nul_pos).unwrap_or(path_raw),
            None => path_raw,
        };
        let path = String::from_utf8_lossy(trimmed).into_owned();
        cursor = path_end;

        let rel_offset = read_u64_le(bytes, cursor)
            .ok_or_else(|| format!("Godot PCK truncated reading offset at entry {idx}"))?;
        let offset = file_base
            .checked_add(rel_offset)
            .ok_or_else(|| format!("Godot PCK offset overflow at entry {idx}"))?;
        cursor = cursor
            .checked_add(8)
            .ok_or_else(|| "Godot PCK cursor overflow".to_string())?;

        let size = read_u64_le(bytes, cursor)
            .ok_or_else(|| format!("Godot PCK truncated reading size at entry {idx}"))?;
        cursor = cursor
            .checked_add(8)
            .ok_or_else(|| "Godot PCK cursor overflow".to_string())?;

        // Skip 16-byte MD5 digest (+ optional 4-byte entry flags in format >= 2).
        let tail_len = if has_entry_flags { 20usize } else { 16usize };
        let next_cursor = cursor
            .checked_add(tail_len)
            .ok_or_else(|| "Godot PCK cursor overflow".to_string())?;
        if bytes.get(cursor..next_cursor).is_none() {
            return Err(format!(
                "Godot PCK truncated reading digest/flags at entry {idx}"
            ));
        }
        cursor = next_cursor;

        entries.push(GodotPckEntry { path, offset, size });
    }

    Ok(GodotPckHeader {
        format_version,
        engine_version,
        entries,
    })
}

/// Parses the 100-byte SQLite 3 database header.
///
/// # Errors
/// Returns an error if the buffer is shorter than 100 bytes, lacks the SQLite 3
/// magic string, or declares an invalid page size.
pub fn parse_sqlite_header(bytes: &[u8]) -> Result<SqliteHeaderInfo, String> {
    if bytes.len() < 100 {
        return Err(format!(
            "SQLite header truncated: requires 100 bytes, got {}",
            bytes.len()
        ));
    }
    let magic = bytes
        .get(0..16)
        .ok_or_else(|| "SQLite header truncated at magic".to_string())?;
    if magic != b"SQLite format 3\0" {
        return Err("invalid SQLite 3 magic string".to_string());
    }

    let raw_page_size =
        read_u16_be(bytes, 16).ok_or_else(|| "SQLite header truncated at page size".to_string())?;
    let page_size = if raw_page_size == 1 {
        65_536u32
    } else if raw_page_size >= 512 && raw_page_size.is_power_of_two() {
        u32::from(raw_page_size)
    } else {
        return Err(format!("invalid SQLite page size field: {raw_page_size}"));
    };

    let page_count = read_u32_be(bytes, 28)
        .ok_or_else(|| "SQLite header truncated at page count".to_string())?;
    let schema_format = read_u32_be(bytes, 44)
        .ok_or_else(|| "SQLite header truncated at schema format".to_string())?;
    let encoding_id = read_u32_be(bytes, 56)
        .ok_or_else(|| "SQLite header truncated at text encoding".to_string())?;

    let encoding = match encoding_id {
        1 => "UTF-8".to_string(),
        2 => "UTF-16le".to_string(),
        3 => "UTF-16be".to_string(),
        other => format!("unknown({other})"),
    };

    Ok(SqliteHeaderInfo {
        page_size,
        encoding,
        schema_format,
        page_count,
    })
}

/// Detects standalone single-file JS executable markers (Bun, Deno, Node SEA) in `bytes`.
#[must_use]
pub fn detect_standalone_js(bytes: &[u8]) -> Option<StandaloneJsInfo> {
    if let Some(offset) = find_subslice(bytes, b"---- Bun! ----") {
        return Some(StandaloneJsInfo {
            runtime: "bun".to_string(),
            marker_offset: offset,
            notes: vec!["Bun standalone executable trailer marker ('---- Bun! ----')".to_string()],
        });
    }

    if let Some(offset) = find_subslice(bytes, b"d3n0l4nd") {
        return Some(StandaloneJsInfo {
            runtime: "deno".to_string(),
            marker_offset: offset,
            notes: vec!["Deno standalone executable marker ('d3n0l4nd')".to_string()],
        });
    }

    if let Some(offset) = find_subslice(bytes, b"NODE_SEA_BLOB") {
        let mut notes =
            vec!["Node.js Single Executable Application resource ('NODE_SEA_BLOB')".to_string()];
        if find_subslice(bytes, b"NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2").is_some() {
            notes.push("Node.js SEA sentinel fuse present".to_string());
        }
        return Some(StandaloneJsInfo {
            runtime: "node_sea".to_string(),
            marker_offset: offset,
            notes,
        });
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_electron_fuses_and_flags_permissive_settings() {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"prefix-bytes");
        buf.extend_from_slice(ELECTRON_FUSE_SENTINEL);
        buf.push(1); // version 1
        buf.push(8); // 8 fuses
        buf.extend_from_slice(b"11011000");

        let report = inspect_electron_fuses(&buf);
        assert!(report.is_some());
        if let Some(rep) = report {
            assert_eq!(rep.sentinel_offset, 12);
            assert_eq!(rep.version, 1);
            assert_eq!(rep.coverage, Coverage::Complete);
            assert_eq!(rep.fuses.get("RunAsNode"), Some(&true));
            assert_eq!(rep.fuses.get("EnableCookieEncryption"), Some(&true));
            assert_eq!(
                rep.fuses.get("EnableNodeOptionsEnvironmentVariable"),
                Some(&false)
            );
            assert_eq!(rep.fuses.get("EnableNodeCliInspectArguments"), Some(&true));
            assert_eq!(rep.fuses.get("OnlyLoadAppFromAsar"), Some(&false));
            assert!(
                rep.findings
                    .iter()
                    .any(|f| f.code == "electron_fuse_run_as_node")
            );
            assert!(
                rep.findings
                    .iter()
                    .any(|f| f.code == "electron_fuse_cli_inspect")
            );
        }
    }

    #[test]
    fn parses_crx2_crx3_and_rejects_crod() {
        // CRX2: 16 + 4 + 6 = 26
        let mut crx2 = Vec::new();
        crx2.extend_from_slice(b"Cr24");
        crx2.extend_from_slice(&2u32.to_le_bytes());
        crx2.extend_from_slice(&4u32.to_le_bytes());
        crx2.extend_from_slice(&6u32.to_le_bytes());
        crx2.extend_from_slice(&[0u8; 10]);
        crx2.extend_from_slice(b"PK\x03\x04");
        assert_eq!(
            parse_crx_header(&crx2),
            Ok(CrxHeader {
                version: 2,
                zip_offset: 26,
            })
        );

        // CRX3: 12 + 8 = 20
        let mut crx3 = Vec::new();
        crx3.extend_from_slice(b"Cr24");
        crx3.extend_from_slice(&3u32.to_le_bytes());
        crx3.extend_from_slice(&8u32.to_le_bytes());
        crx3.extend_from_slice(&[0u8; 8]);
        crx3.extend_from_slice(b"PK\x03\x04");
        assert_eq!(
            parse_crx_header(&crx3),
            Ok(CrxHeader {
                version: 3,
                zip_offset: 20,
            })
        );

        // CrOD differential update rejected clearly.
        let crod = b"CrOD\x00\x00\x00\x00";
        let err = parse_crx_header(crod);
        assert!(err.is_err());
        if let Err(msg) = err {
            assert!(msg.contains("CrOD"));
        }
    }

    fn build_asar(json: &str) -> Vec<u8> {
        let json_bytes = json.as_bytes();
        let json_len = u32::try_from(json_bytes.len()).unwrap_or(0);
        let pad = (4 - (json_bytes.len() % 4)) % 4;
        let payload_size = json_len
            .saturating_add(4)
            .saturating_add(u32::try_from(pad).unwrap_or(0));
        let header_pickle_size = payload_size.saturating_add(4);

        let mut out = Vec::new();
        out.extend_from_slice(&4u32.to_le_bytes());
        out.extend_from_slice(&header_pickle_size.to_le_bytes());
        out.extend_from_slice(&payload_size.to_le_bytes());
        out.extend_from_slice(&json_len.to_le_bytes());
        out.extend_from_slice(json_bytes);
        out.extend(std::iter::repeat_n(0u8, pad));
        out
    }

    #[test]
    fn parses_asar_header_and_blocks_traversal() {
        let valid = build_asar(
            r#"{"files":{"app":{"files":{"main.js":{"size":42,"offset":"0"},"native.node":{"size":100,"unpacked":true}}}}}"#,
        );
        let parsed = parse_asar_header(&valid);
        assert!(parsed.is_ok());
        if let Ok(hdr) = parsed {
            assert_eq!(hdr.data_offset, valid.len());
            assert_eq!(hdr.entries.len(), 2);
            assert!(hdr.entries.iter().any(|e| {
                e.path == "app/main.js" && e.size == 42 && e.offset == Some(0) && !e.unpacked
            }));
            assert!(hdr.entries.iter().any(|e| {
                e.path == "app/native.node" && e.size == 100 && e.offset.is_none() && e.unpacked
            }));
        }

        let hostile = build_asar(r#"{"files":{"../escape.js":{"size":1,"offset":"0"}}}"#);
        assert!(parse_asar_header(&hostile).is_err());
    }

    #[test]
    fn parses_godot_pck_v2_entries() {
        let mut pck = Vec::new();
        pck.extend_from_slice(b"GDPC");
        pck.extend_from_slice(&2u32.to_le_bytes()); // format v2
        pck.extend_from_slice(&4u32.to_le_bytes()); // major
        pck.extend_from_slice(&2u32.to_le_bytes()); // minor
        pck.extend_from_slice(&1u32.to_le_bytes()); // patch
        pck.extend_from_slice(&0u32.to_le_bytes()); // flags
        pck.extend_from_slice(&256u64.to_le_bytes()); // file_base
        pck.extend_from_slice(&[0u8; 64]); // 16 reserved u32s
        pck.extend_from_slice(&1u32.to_le_bytes()); // file_count = 1
        // Entry 0: "res://main.gd\0\0\0" (16 bytes)
        let path = b"res://main.gd\0\0\0";
        pck.extend_from_slice(&16u32.to_le_bytes());
        pck.extend_from_slice(path);
        pck.extend_from_slice(&32u64.to_le_bytes()); // rel offset
        pck.extend_from_slice(&128u64.to_le_bytes()); // size
        pck.extend_from_slice(&[0xAAu8; 16]); // md5
        pck.extend_from_slice(&0u32.to_le_bytes()); // entry flags

        let parsed = parse_godot_pck(&pck);
        assert!(parsed.is_ok());
        if let Ok(hdr) = parsed {
            assert_eq!(hdr.format_version, 2);
            assert_eq!(hdr.engine_version, "4.2.1");
            assert_eq!(hdr.entries.len(), 1);
            if let Some(entry) = hdr.entries.first() {
                assert_eq!(entry.path, "res://main.gd");
                assert_eq!(entry.offset, 288);
                assert_eq!(entry.size, 128);
            }
        }
    }

    #[test]
    fn parses_sqlite_header_including_64k_page_size() {
        let mut hdr = [0u8; 100];
        if let Some(dst) = hdr.get_mut(0..16) {
            dst.copy_from_slice(b"SQLite format 3\0");
        }
        // page size = 1 => 65536
        if let Some(dst) = hdr.get_mut(16..18) {
            dst.copy_from_slice(&1u16.to_be_bytes());
        }
        // page count = 12
        if let Some(dst) = hdr.get_mut(28..32) {
            dst.copy_from_slice(&12u32.to_be_bytes());
        }
        // schema format = 4
        if let Some(dst) = hdr.get_mut(44..48) {
            dst.copy_from_slice(&4u32.to_be_bytes());
        }
        // encoding = 1 (UTF-8)
        if let Some(dst) = hdr.get_mut(56..60) {
            dst.copy_from_slice(&1u32.to_be_bytes());
        }

        let parsed = parse_sqlite_header(&hdr);
        assert_eq!(
            parsed,
            Ok(SqliteHeaderInfo {
                page_size: 65_536,
                encoding: "UTF-8".to_string(),
                schema_format: 4,
                page_count: 12,
            })
        );
    }

    #[test]
    fn detects_bun_deno_and_node_sea_markers() {
        let bun = detect_standalone_js(b"binary-data---- Bun! ----tail");
        assert!(bun.is_some());
        if let Some(info) = bun {
            assert_eq!(info.runtime, "bun");
            assert_eq!(info.marker_offset, 11);
        }

        let deno = detect_standalone_js(b"xxx d3n0l4nd yyy");
        assert!(deno.is_some());
        if let Some(info) = deno {
            assert_eq!(info.runtime, "deno");
            assert_eq!(info.marker_offset, 4);
        }

        let sea = detect_standalone_js(b"abcNODE_SEA_BLOBdef");
        assert!(sea.is_some());
        if let Some(info) = sea {
            assert_eq!(info.runtime, "node_sea");
            assert_eq!(info.marker_offset, 3);
        }
    }
}
