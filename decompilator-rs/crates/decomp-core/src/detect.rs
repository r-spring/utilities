//! Pure magic-byte and structural file format detection.
//!
//! Classifies executables, archives, bytecode, game packs, ML weight containers,
//! databases, and JS/source-map payloads purely from `head` and `tail` byte
//! slices — never trusting file extensions alone. Enriches reports with
//! [`crate::native_meta`], [`crate::model_scan`], and [`crate::formats`]
//! parsers while preserving honest [`Coverage`] and explicit [`Limitation`]
//! records.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::REPORT_SCHEMA_VERSION;
use crate::coverage::{ConfidenceBps, Coverage, Finding, FindingSeverity, Limitation};
use crate::formats::{
    detect_standalone_js, find_subslice, inspect_electron_fuses, parse_asar_header,
    parse_crx_header, parse_godot_pck, parse_sqlite_header,
};
use crate::model_scan::{ModelKind, inspect_model_bytes};
use crate::native_meta::{NativeKind, inspect_native_bytes};

/// PyInstaller CArchive trailer cookie (`MEI\x0c\x0b\x0a\x0b\x0e`).
const PYINSTALLER_COOKIE: &[u8] = b"MEI\x0c\x0b\x0a\x0b\x0e";
/// Hermes bytecode 8-byte file magic.
const HERMES_MAGIC: &[u8] = &[0xC6, 0x1F, 0xBC, 0x03, 0xC1, 0x03, 0x19, 0x1F];
/// AutoIt3 compiled script 16-byte marker.
const AUTOIT3_SIG: &[u8] = &[
    0xA3, 0x48, 0x4B, 0xBE, 0x98, 0x6C, 0x4A, 0xA9, 0x99, 0x4C, 0x53, 0x0A, 0x86, 0xD6, 0x48, 0x7D,
];
/// NSIS installer header signature.
const NSIS_SIG: &[u8] = b"\xEF\xBE\xAD\xDENullsoftInst";

/// Normalized identifier for every recognized file/container format.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FormatId {
    /// Windows Portable Executable (PE32 / PE32+).
    Pe,
    /// .NET CLR assembly hosted inside a PE binary.
    DotNet,
    /// Executable and Linkable Format (ELF32 / ELF64).
    Elf,
    /// Single-architecture Apple Mach-O binary.
    MachO,
    /// Multi-architecture ("fat") Apple Mach-O binary.
    MachOUniversal,
    /// Java Virtual Machine bytecode class file (`.class`).
    JavaClass,
    /// Android Package archive (`.apk`).
    Apk,
    /// Java Archive (`.jar`).
    Jar,
    /// WebAssembly binary module (`.wasm`).
    Wasm,
    /// PKZIP archive (`.zip`).
    Zip,
    /// Chrome Extension container (`CRX2` / `CRX3`).
    Crx,
    /// Electron Atom Shell Archive (`.asar`).
    Asar,
    /// POSIX ustar tape archive (`.tar`).
    Tar,
    /// Gzip compressed stream (`.gz`).
    Gzip,
    /// XZ compressed stream (`.xz`).
    Xz,
    /// Zstandard compressed stream (`.zst`).
    Zstd,
    /// 7-Zip archive (`.7z`).
    SevenZip,
    /// CPython compiled bytecode file (`.pyc`).
    Pyc,
    /// PyInstaller frozen executable / CArchive.
    PyInstaller,
    /// Lua compiled bytecode chunk (`.luac`).
    Lua,
    /// LuaJIT compiled bytecode chunk.
    LuaJit,
    /// Adobe/Macromedia Shockwave Flash (`.swf`).
    Swf,
    /// AutoIt v3 compiled script executable or payload.
    AutoIt,
    /// Meta Hermes JavaScript engine bytecode (`.hbc`).
    Hermes,
    /// Unity AssetBundle container (`UnityFS` / `UnityWeb` / `UnityRaw`).
    UnityFs,
    /// Godot Engine resource pack (`.pck`).
    GodotPck,
    /// Qt Binary Resource file (`.rcc`).
    QtRcc,
    /// SQLite 3 relational database file.
    Sqlite,
    /// GGML Unified Format ML model (`.gguf`).
    Gguf,
    /// Hugging Face Safetensors ML weights (`.safetensors`).
    Safetensors,
    /// Python Pickle serialized object stream.
    Pickle,
    /// Bun single-file standalone executable.
    BunStandalone,
    /// Deno compiled standalone executable.
    DenoStandalone,
    /// Node.js Single Executable Application (SEA).
    NodeSea,
    /// JavaScript or TypeScript source text.
    JavaScript,
    /// Source Map v3 JSON document (`.map`).
    SourceMap,
    /// Unrecognized format (honest fallback).
    Unknown,
}

/// A single matched format hypothesis backed by concrete byte evidence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FormatMatch {
    /// Stable machine-readable format identifier.
    pub id: FormatId,
    /// Human-readable display label.
    pub label: String,
    /// Confidence score in basis points (`0..=10_000`).
    pub confidence: ConfidenceBps,
    /// Concrete magic/structural evidence supporting this match.
    pub evidence: Vec<String>,
    /// Key-value format details extracted from headers.
    pub details: BTreeMap<String, String>,
}

/// Complete detection report produced from sampled head/tail byte slices.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetectionReport {
    /// Report schema version (`REPORT_SCHEMA_VERSION`).
    pub schema_version: u32,
    /// Input display name (filename or virtual label).
    pub name: String,
    /// Total file size in bytes.
    pub size: u64,
    /// Honest coverage indicator reflecting whether full bytes were seen.
    pub coverage: Coverage,
    /// Ranked list of matched formats (highest confidence first).
    pub matches: Vec<FormatMatch>,
    /// Static security and structural findings collected from enriched parsers.
    pub findings: Vec<Finding>,
    /// Explicit limitations explaining any partial or uninspected surfaces.
    pub limitations: Vec<Limitation>,
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    let end = offset.checked_add(2)?;
    let arr: [u8; 2] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u16::from_le_bytes(arr))
}

fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    let end = offset.checked_add(2)?;
    let arr: [u8; 2] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u16::from_be_bytes(arr))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    let arr: [u8; 4] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u32::from_le_bytes(arr))
}

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    let arr: [u8; 4] = bytes.get(offset..end)?.try_into().ok()?;
    Some(u32::from_be_bytes(arr))
}

fn add_match(matches: &mut Vec<FormatMatch>, candidate: FormatMatch) {
    if let Some(existing) = matches.iter_mut().find(|m| m.id == candidate.id) {
        if candidate.confidence > existing.confidence {
            existing.confidence = candidate.confidence;
        }
        for ev in candidate.evidence {
            if !existing.evidence.iter().any(|e| e == &ev) {
                existing.evidence.push(ev);
            }
        }
        for (k, v) in candidate.details {
            existing.details.entry(k).or_insert(v);
        }
    } else {
        matches.push(candidate);
    }
}

/// Detects file formats and extracts structural metadata from `head` and `tail` slices.
#[must_use]
pub fn detect_bytes(name: &str, head: &[u8], tail: &[u8], total_size: u64) -> DetectionReport {
    let mut matches: Vec<FormatMatch> = Vec::new();
    let mut findings: Vec<Finding> = Vec::new();
    let mut limitations: Vec<Limitation> = Vec::new();

    let head_len_u64 = u64::try_from(head.len()).unwrap_or(u64::MAX);
    let mut coverage = if total_size == 0 || (head.is_empty() && tail.is_empty()) {
        limitations.push(Limitation::new(
            "empty_input",
            "Input buffer is empty; no bytes available for format detection.",
        ));
        Coverage::Unknown
    } else if head_len_u64 >= total_size {
        Coverage::Complete
    } else {
        limitations.push(Limitation::new(
            "sampled_head_tail",
            format!(
                "Inspected {} head bytes and {} tail bytes out of {total_size} total bytes.",
                head.len(),
                tail.len()
            ),
        ));
        Coverage::Partial
    };

    if !head.is_empty() || !tail.is_empty() {
        detect_native_and_java(
            head,
            tail,
            &mut matches,
            &mut findings,
            &mut limitations,
            &mut coverage,
        );
        detect_containers_and_archives(head, tail, &mut matches, &mut findings, &mut limitations);
        detect_bytecode_and_engines(head, tail, &mut matches, &mut limitations);
        detect_models_and_databases(
            head,
            &mut matches,
            &mut findings,
            &mut limitations,
            &mut coverage,
        );
        detect_overlays_and_runtimes(head, tail, &mut matches, &mut findings, &mut limitations);
        if matches.is_empty() {
            detect_text_formats(head, head_len_u64 >= total_size, &mut matches);
        }
    }

    if matches.is_empty() {
        add_match(
            &mut matches,
            FormatMatch {
                id: FormatId::Unknown,
                label: "Unknown Format".to_string(),
                confidence: ConfidenceBps::ZERO,
                evidence: vec!["no known binary magic or structural signature matched".to_string()],
                details: BTreeMap::new(),
            },
        );
        if coverage == Coverage::Complete {
            coverage = Coverage::Unknown;
        }
    }

    matches.sort_by(|a, b| {
        b.confidence
            .cmp(&a.confidence)
            .then_with(|| a.id.cmp(&b.id))
    });

    DetectionReport {
        schema_version: REPORT_SCHEMA_VERSION,
        name: name.to_string(),
        size: total_size,
        coverage,
        matches,
        findings,
        limitations,
    }
}

fn detect_native_and_java(
    head: &[u8],
    tail: &[u8],
    matches: &mut Vec<FormatMatch>,
    findings: &mut Vec<Finding>,
    limitations: &mut Vec<Limitation>,
    coverage: &mut Coverage,
) {
    // Check CAFEBABE Java .class explicitly before native fallback.
    if head.get(0..4) == Some(&[0xCA, 0xFE, 0xBA, 0xBE])
        && let Some(word1) = read_u32_be(head, 4)
        && word1 >= 45
    {
        let minor = read_u16_be(head, 4).unwrap_or(0);
        let major = read_u16_be(head, 6).unwrap_or(0);
        let mut details = BTreeMap::new();
        details.insert("major_version".to_string(), major.to_string());
        details.insert("minor_version".to_string(), minor.to_string());
        add_match(
            matches,
            FormatMatch {
                id: FormatId::JavaClass,
                label: "Java Class Bytecode".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec![format!(
                    "CAFEBABE magic with Java classfile version {major}.{minor}"
                )],
                details,
            },
        );
        return;
    }

    if let Some(meta) = inspect_native_bytes(head) {
        let (id, label, magic_ev) = match meta.kind {
            NativeKind::Pe => (
                FormatId::Pe,
                "Windows PE Executable",
                "MZ + PE\\0\\0 header",
            ),
            NativeKind::Elf => (FormatId::Elf, "ELF Executable", "0x7F ELF header"),
            NativeKind::MachO => (FormatId::MachO, "Mach-O Executable", "Mach-O binary header"),
            NativeKind::MachOUniversal => (
                FormatId::MachOUniversal,
                "Mach-O Universal Binary",
                "Mach-O fat_header (nfat_arch < 40)",
            ),
        };

        let mut details = BTreeMap::new();
        details.insert("arch".to_string(), meta.arch.clone());
        if meta.bits != 0 {
            details.insert("bits".to_string(), meta.bits.to_string());
        }
        if let Some(v) = meta.hardening.aslr_or_pie {
            details.insert("aslr_or_pie".to_string(), v.to_string());
        }
        if let Some(v) = meta.hardening.nx_or_dep {
            details.insert("nx_or_dep".to_string(), v.to_string());
        }
        if let Some(v) = meta.hardening.cfg {
            details.insert("cfg".to_string(), v.to_string());
        }
        if let Some(ref relro) = meta.hardening.relro {
            details.insert("relro".to_string(), relro.clone());
        }
        if let Some(v) = meta.hardening.signed_or_certs {
            details.insert("signed_or_certs".to_string(), v.to_string());
        }
        if let Some(v) = meta.hardening.fairplay_encrypted {
            details.insert("fairplay_encrypted".to_string(), v.to_string());
        }
        if let Some(ref go_ver) = meta.go_build_info {
            details.insert("go_build_info".to_string(), go_ver.clone());
        }
        if !meta.compiler_hints.is_empty() {
            details.insert("compiler_hints".to_string(), meta.compiler_hints.join(","));
        }

        let mut evidence = vec![magic_ev.to_string()];
        if meta.kind == NativeKind::Pe {
            if find_subslice(head, NSIS_SIG).is_some() || find_subslice(tail, NSIS_SIG).is_some() {
                details.insert("installer".to_string(), "nsis".to_string());
                evidence.push("NSIS NullsoftInst header signature".to_string());
                findings.push(Finding::new(
                    FindingSeverity::Info,
                    "installer_nsis",
                    "PE executable contains an NSIS installer payload marker.",
                    None,
                ));
            }
            if find_subslice(head, b"Inno Setup Setup Data").is_some()
                || find_subslice(tail, b"Inno Setup Setup Data").is_some()
                || find_subslice(head, b"Inno Setup Messages").is_some()
                || find_subslice(tail, b"Inno Setup Messages").is_some()
            {
                details.insert("installer".to_string(), "inno_setup".to_string());
                evidence.push("Inno Setup installer marker".to_string());
                findings.push(Finding::new(
                    FindingSeverity::Info,
                    "installer_inno",
                    "PE executable contains an Inno Setup installer marker.",
                    None,
                ));
            }
        }

        add_match(
            matches,
            FormatMatch {
                id,
                label: label.to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence,
                details,
            },
        );

        if meta.is_dotnet {
            let mut clr_details = BTreeMap::new();
            clr_details.insert("host_arch".to_string(), meta.arch);
            add_match(
                matches,
                FormatMatch {
                    id: FormatId::DotNet,
                    label: ".NET CLR Assembly".to_string(),
                    confidence: ConfidenceBps::CERTAIN,
                    evidence: vec![
                        "PE CLR runtime header (DataDirectory[14]) non-empty".to_string(),
                    ],
                    details: clr_details,
                },
            );
        }

        if meta.coverage == Coverage::Partial && *coverage == Coverage::Complete {
            *coverage = Coverage::Partial;
        }
        findings.extend(meta.findings);
        limitations.extend(meta.limitations);
    } else if head.get(0..2) == Some(b"MZ") {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Pe,
                label: "DOS / PE Executable".to_string(),
                confidence: ConfidenceBps::LOW,
                evidence: vec![
                    "DOS MZ signature (valid PE header not found in head slice)".to_string(),
                ],
                details: BTreeMap::new(),
            },
        );
    }
}

fn detect_containers_and_archives(
    head: &[u8],
    tail: &[u8],
    matches: &mut Vec<FormatMatch>,
    findings: &mut Vec<Finding>,
    limitations: &mut Vec<Limitation>,
) {
    // CRX2 / CRX3 / CrOD
    if head.get(0..4) == Some(b"Cr24") || head.get(0..4) == Some(b"CrOD") {
        let mut details = BTreeMap::new();
        let (confidence, evidence) = match parse_crx_header(head) {
            Ok(hdr) => {
                details.insert("version".to_string(), hdr.version.to_string());
                details.insert("zip_offset".to_string(), hdr.zip_offset.to_string());
                (
                    ConfidenceBps::CERTAIN,
                    vec![format!(
                        "CRX{} container header (zip_offset={})",
                        hdr.version, hdr.zip_offset
                    )],
                )
            }
            Err(err) => {
                limitations.push(Limitation::new("crx_header_error", err.clone()));
                (ConfidenceBps::STRONG, vec![err])
            }
        };
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Crx,
                label: "Chrome Extension (CRX)".to_string(),
                confidence,
                evidence,
                details,
            },
        );
    }

    // ASAR (Chromium Pickle framed JSON)
    if head.get(0..4) == Some(&[0x04, 0x00, 0x00, 0x00])
        && let Ok(asar) = parse_asar_header(head)
    {
        let mut details = BTreeMap::new();
        details.insert("data_offset".to_string(), asar.data_offset.to_string());
        details.insert("entry_count".to_string(), asar.entries.len().to_string());
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Asar,
                label: "Electron ASAR Archive".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec![format!(
                    "Chromium Pickle framed ASAR JSON header ({} entries)",
                    asar.entries.len()
                )],
                details,
            },
        );
    }

    // ZIP / APK / JAR
    if head.get(0..4) == Some(b"PK\x03\x04")
        || head.get(0..4) == Some(b"PK\x05\x06")
        || head.get(0..4) == Some(b"PK\x07\x08")
    {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Zip,
                label: "ZIP Archive".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["PKZIP magic header".to_string()],
                details: BTreeMap::new(),
            },
        );

        let has_manifest_xml = find_subslice(head, b"AndroidManifest.xml").is_some()
            || find_subslice(tail, b"AndroidManifest.xml").is_some();
        let has_classes_dex = find_subslice(head, b"classes.dex").is_some()
            || find_subslice(tail, b"classes.dex").is_some();
        let has_resources_arsc = find_subslice(head, b"resources.arsc").is_some()
            || find_subslice(tail, b"resources.arsc").is_some();

        if has_manifest_xml || has_classes_dex || has_resources_arsc {
            let mut apk_evidence = Vec::new();
            if has_manifest_xml {
                apk_evidence.push("ZIP contains AndroidManifest.xml".to_string());
            }
            if has_classes_dex {
                apk_evidence.push("ZIP contains classes.dex".to_string());
            }
            if has_resources_arsc {
                apk_evidence.push("ZIP contains resources.arsc".to_string());
            }
            add_match(
                matches,
                FormatMatch {
                    id: FormatId::Apk,
                    label: "Android Package (APK)".to_string(),
                    confidence: ConfidenceBps::HIGH,
                    evidence: apk_evidence,
                    details: BTreeMap::new(),
                },
            );
        } else {
            let has_jar_manifest = find_subslice(head, b"META-INF/MANIFEST.MF").is_some()
                || find_subslice(tail, b"META-INF/MANIFEST.MF").is_some();
            if has_jar_manifest {
                add_match(
                    matches,
                    FormatMatch {
                        id: FormatId::Jar,
                        label: "Java Archive (JAR)".to_string(),
                        confidence: ConfidenceBps::STRONG,
                        evidence: vec!["ZIP contains META-INF/MANIFEST.MF".to_string()],
                        details: BTreeMap::new(),
                    },
                );
            }
        }

        if find_subslice(head, b"data.pkl").is_some() || find_subslice(tail, b"data.pkl").is_some()
        {
            findings.push(Finding::new(
                FindingSeverity::Info,
                "zip_embedded_pickle",
                "ZIP archive references 'data.pkl' (common in PyTorch checkpoints); scan inner pickle before loading.",
                None,
            ));
        }
    }

    // TAR (POSIX ustar magic at offset 257)
    if head.get(257..262) == Some(b"ustar") {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Tar,
                label: "POSIX TAR Archive".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["'ustar' signature at offset 257".to_string()],
                details: BTreeMap::new(),
            },
        );
    }

    // Gzip
    if head.get(0..3) == Some(&[0x1F, 0x8B, 0x08]) {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Gzip,
                label: "Gzip Compressed Stream".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["Gzip magic 1F 8B 08 (deflate)".to_string()],
                details: BTreeMap::new(),
            },
        );
    }

    // XZ
    if head.get(0..6) == Some(&[0xFD, 0x37, 0x7A, 0x58, 0x5A, 0x00]) {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Xz,
                label: "XZ Compressed Stream".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["XZ magic FD 37 7A 58 5A 00".to_string()],
                details: BTreeMap::new(),
            },
        );
    }

    // Zstd
    if head.get(0..4) == Some(&[0x28, 0xB5, 0x2F, 0xFD]) {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Zstd,
                label: "Zstandard Compressed Stream".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["Zstd frame magic 28 B5 2F FD".to_string()],
                details: BTreeMap::new(),
            },
        );
    }

    // 7-Zip
    if head.get(0..6) == Some(&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]) {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::SevenZip,
                label: "7-Zip Archive".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["7z signature 37 7A BC AF 27 1C".to_string()],
                details: BTreeMap::new(),
            },
        );
    }
}

fn detect_bytecode_and_engines(
    head: &[u8],
    tail: &[u8],
    matches: &mut Vec<FormatMatch>,
    limitations: &mut Vec<Limitation>,
) {
    // WebAssembly
    if head.get(0..4) == Some(b"\x00asm")
        && let Some(ver) = read_u32_le(head, 4)
    {
        let mut details = BTreeMap::new();
        details.insert("version".to_string(), ver.to_string());
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Wasm,
                label: "WebAssembly Binary".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec![format!("\\0asm magic (version {ver})")],
                details,
            },
        );
    }

    // CPython .pyc
    if head.len() >= 12
        && head.get(2..4) == Some(&[0x0D, 0x0A])
        && let Some(magic_num) = read_u16_le(head, 0)
        && ((3000..=3700).contains(&magic_num) || (62000..=62300).contains(&magic_num))
    {
        let has_code_obj = head.get(16).copied() == Some(0xE3)
            || head.get(16).copied() == Some(0x63)
            || head.get(12).copied() == Some(0xE3)
            || head.get(12).copied() == Some(0x63);
        let confidence = if has_code_obj {
            ConfidenceBps::HIGH
        } else {
            ConfidenceBps::STRONG
        };
        let mut details = BTreeMap::new();
        details.insert("magic_number".to_string(), magic_num.to_string());
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Pyc,
                label: "Python Compiled Bytecode (.pyc)".to_string(),
                confidence,
                evidence: vec![format!("CPython magic {magic_num} + CRLF header")],
                details,
            },
        );
    }

    // Lua / LuaJIT
    if head.get(0..4) == Some(b"\x1bLua") {
        let mut details = BTreeMap::new();
        if let Some(&ver) = head.get(4) {
            details.insert(
                "version".to_string(),
                format!("{}.{}", ver >> 4, ver & 0x0F),
            );
        }
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Lua,
                label: "Lua Bytecode".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["0x1B 'Lua' bytecode signature".to_string()],
                details,
            },
        );
    } else if head.get(0..3) == Some(b"\x1bLJ") {
        let mut details = BTreeMap::new();
        if let Some(&ver) = head.get(3) {
            details.insert("version".to_string(), ver.to_string());
        }
        add_match(
            matches,
            FormatMatch {
                id: FormatId::LuaJit,
                label: "LuaJIT Bytecode".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["0x1B 'LJ' LuaJIT bytecode signature".to_string()],
                details,
            },
        );
    }

    // SWF (FWS / CWS / ZWS)
    if head.len() >= 8
        && let Some(sig) = head.get(0..3)
        && let Some(&ver) = head.get(3)
        && (1..=60).contains(&ver)
    {
        let comp = match sig {
            b"FWS" => Some("uncompressed"),
            b"CWS" => Some("zlib"),
            b"ZWS" => Some("lzma"),
            _ => None,
        };
        if let Some(compression) = comp {
            let mut details = BTreeMap::new();
            details.insert("compression".to_string(), compression.to_string());
            details.insert("version".to_string(), ver.to_string());
            add_match(
                matches,
                FormatMatch {
                    id: FormatId::Swf,
                    label: "Shockwave Flash (SWF)".to_string(),
                    confidence: ConfidenceBps::CERTAIN,
                    evidence: vec![format!(
                        "{} magic (SWF version {ver}, {compression})",
                        String::from_utf8_lossy(sig)
                    )],
                    details,
                },
            );
        }
    }

    // AutoIt v3 compiled script
    if find_subslice(head, AUTOIT3_SIG).is_some()
        || find_subslice(tail, AUTOIT3_SIG).is_some()
        || find_subslice(head, b"AU3!EA06").is_some()
        || find_subslice(tail, b"AU3!EA06").is_some()
        || find_subslice(head, b"AU3!EA05").is_some()
        || find_subslice(tail, b"AU3!EA05").is_some()
    {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::AutoIt,
                label: "AutoIt Compiled Script".to_string(),
                confidence: ConfidenceBps::HIGH,
                evidence: vec!["AutoIt3 EA06/signature marker detected".to_string()],
                details: BTreeMap::new(),
            },
        );
    }

    // Hermes bytecode
    if head.get(0..8) == Some(HERMES_MAGIC) {
        let mut details = BTreeMap::new();
        if let Some(ver) = read_u32_le(head, 8) {
            details.insert("bytecode_version".to_string(), ver.to_string());
        }
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Hermes,
                label: "Hermes JavaScript Bytecode".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["Hermes 8-byte magic C6 1F BC 03 C1 03 19 1F".to_string()],
                details,
            },
        );
    }

    // UnityFS / UnityWeb / UnityRaw
    if head.get(0..8) == Some(b"UnityFS\0")
        || head.get(0..9) == Some(b"UnityWeb\0")
        || head.get(0..9) == Some(b"UnityRaw\0")
    {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::UnityFs,
                label: "Unity AssetBundle (UnityFS)".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["UnityFS/UnityWeb/UnityRaw bundle header".to_string()],
                details: BTreeMap::new(),
            },
        );
    }

    // Godot PCK
    if head.get(0..4) == Some(b"GDPC") {
        let mut details = BTreeMap::new();
        let evidence = match parse_godot_pck(head) {
            Ok(pck) => {
                details.insert("format_version".to_string(), pck.format_version.to_string());
                details.insert("engine_version".to_string(), pck.engine_version.clone());
                details.insert("entry_count".to_string(), pck.entries.len().to_string());
                vec![format!(
                    "GDPC format v{} (Godot {}, {} entries)",
                    pck.format_version,
                    pck.engine_version,
                    pck.entries.len()
                )]
            }
            Err(err) => {
                limitations.push(Limitation::new("godot_pck_parse_note", err));
                vec!["GDPC magic header".to_string()]
            }
        };
        add_match(
            matches,
            FormatMatch {
                id: FormatId::GodotPck,
                label: "Godot Resource Pack (PCK)".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence,
                details,
            },
        );
    }

    // Qt Binary Resource (RCC)
    if head.get(0..4) == Some(b"qres") {
        let mut details = BTreeMap::new();
        if let Some(ver) = read_u32_be(head, 4) {
            details.insert("version".to_string(), ver.to_string());
        }
        add_match(
            matches,
            FormatMatch {
                id: FormatId::QtRcc,
                label: "Qt Binary Resource (RCC)".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence: vec!["'qres' Qt RCC header magic".to_string()],
                details,
            },
        );
    }
}

fn detect_models_and_databases(
    head: &[u8],
    matches: &mut Vec<FormatMatch>,
    findings: &mut Vec<Finding>,
    limitations: &mut Vec<Limitation>,
    coverage: &mut Coverage,
) {
    // SQLite 3
    if head.get(0..16) == Some(b"SQLite format 3\0") {
        let mut details = BTreeMap::new();
        let evidence = match parse_sqlite_header(head) {
            Ok(info) => {
                details.insert("page_size".to_string(), info.page_size.to_string());
                details.insert("encoding".to_string(), info.encoding.clone());
                details.insert("schema_format".to_string(), info.schema_format.to_string());
                details.insert("page_count".to_string(), info.page_count.to_string());
                vec![format!(
                    "SQLite 3 header (page_size={}, encoding={}, pages={})",
                    info.page_size, info.encoding, info.page_count
                )]
            }
            Err(err) => {
                limitations.push(Limitation::new("sqlite_header_error", err));
                vec!["SQLite format 3 magic".to_string()]
            }
        };
        add_match(
            matches,
            FormatMatch {
                id: FormatId::Sqlite,
                label: "SQLite 3 Database".to_string(),
                confidence: ConfidenceBps::CERTAIN,
                evidence,
                details,
            },
        );
    }

    // ML models: GGUF, Safetensors, Pickle
    if let Some(model) = inspect_model_bytes(head) {
        let mut details = BTreeMap::new();
        if let Some(ver) = model.version {
            details.insert("version".to_string(), ver.to_string());
        }
        if let Some(tc) = model.tensor_count {
            details.insert("tensor_count".to_string(), tc.to_string());
        }
        if let Some(mc) = model.metadata_count {
            details.insert("metadata_count".to_string(), mc.to_string());
        }
        if !model.pickle_globals.is_empty() {
            details.insert(
                "pickle_globals_count".to_string(),
                model.pickle_globals.len().to_string(),
            );
        }

        let (id, label, confidence, ev) = match model.kind {
            ModelKind::Gguf => (
                FormatId::Gguf,
                "GGUF ML Model",
                ConfidenceBps::CERTAIN,
                "GGUF magic header",
            ),
            ModelKind::Safetensors => (
                FormatId::Safetensors,
                "Safetensors ML Weights",
                ConfidenceBps::HIGH,
                "Safetensors length-prefixed JSON tensor metadata header",
            ),
            ModelKind::Pickle => (
                FormatId::Pickle,
                "Python Pickle Stream",
                ConfidenceBps::HIGH,
                "Python Pickle PROTO (0x80) opcode stream",
            ),
        };

        add_match(
            matches,
            FormatMatch {
                id,
                label: label.to_string(),
                confidence,
                evidence: vec![ev.to_string()],
                details,
            },
        );

        if model.coverage == Coverage::Partial && *coverage == Coverage::Complete {
            *coverage = Coverage::Partial;
        }
        findings.extend(model.findings);
        limitations.extend(model.limitations);
    }
}

fn detect_overlays_and_runtimes(
    head: &[u8],
    tail: &[u8],
    matches: &mut Vec<FormatMatch>,
    findings: &mut Vec<Finding>,
    limitations: &mut Vec<Limitation>,
) {
    // PyInstaller MEI trailer cookie
    if find_subslice(tail, PYINSTALLER_COOKIE).is_some()
        || find_subslice(head, PYINSTALLER_COOKIE).is_some()
    {
        add_match(
            matches,
            FormatMatch {
                id: FormatId::PyInstaller,
                label: "PyInstaller Frozen Executable".to_string(),
                confidence: ConfidenceBps::HIGH,
                evidence: vec!["PyInstaller MEI cookie (MEI\\x0c\\x0b\\x0a\\x0b\\x0e)".to_string()],
                details: BTreeMap::new(),
            },
        );
    }

    // Standalone JS executables (Bun / Deno / Node SEA)
    let js_info = detect_standalone_js(tail).or_else(|| detect_standalone_js(head));
    if let Some(info) = js_info {
        let (id, label) = match info.runtime.as_str() {
            "bun" => (FormatId::BunStandalone, "Bun Standalone Executable"),
            "deno" => (FormatId::DenoStandalone, "Deno Standalone Executable"),
            _ => (FormatId::NodeSea, "Node.js Single Executable Application"),
        };
        let mut details = BTreeMap::new();
        details.insert("runtime".to_string(), info.runtime);
        details.insert(
            "marker_offset".to_string(),
            format!("0x{:x}", info.marker_offset),
        );
        add_match(
            matches,
            FormatMatch {
                id,
                label: label.to_string(),
                confidence: ConfidenceBps::HIGH,
                evidence: info.notes,
                details,
            },
        );
    }

    // Electron fuses embedded inside native binaries
    let fuses = inspect_electron_fuses(head).or_else(|| inspect_electron_fuses(tail));
    if let Some(rep) = fuses {
        findings.push(Finding::new(
            FindingSeverity::Info,
            "electron_fuses_present",
            format!(
                "Electron fuse block v{} detected ({} fuses decoded).",
                rep.version,
                rep.fuses.len()
            ),
            Some(format!("offset:0x{:x}", rep.sentinel_offset)),
        ));
        findings.extend(rep.findings);
        limitations.extend(rep.limitations);
    }
}

fn detect_text_formats(head: &[u8], full_file: bool, matches: &mut Vec<FormatMatch>) {
    // Decode longest valid UTF-8 prefix of head (handles arbitrary byte-boundary cuts).
    let text = match std::str::from_utf8(head) {
        Ok(s) => s,
        Err(err) => {
            let valid_len = err.valid_up_to();
            if valid_len == 0 || valid_len.saturating_add(4) < head.len() {
                return;
            }
            match head
                .get(..valid_len)
                .and_then(|s| std::str::from_utf8(s).ok())
            {
                Some(s) => s,
                None => return,
            }
        }
    };

    let trimmed = text.trim_start_matches('\u{FEFF}').trim_start();
    if trimmed.is_empty() {
        return;
    }

    // Source Map v3 JSON
    if trimmed.starts_with('{') {
        if full_file
            && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed)
            && map.get("version").and_then(Value::as_u64) == Some(3)
            && (map.contains_key("mappings") || map.contains_key("sections"))
        {
            let mut details = BTreeMap::new();
            details.insert("version".to_string(), "3".to_string());
            if let Some(sources) = map.get("sources").and_then(Value::as_array) {
                details.insert("sources_count".to_string(), sources.len().to_string());
            }
            add_match(
                matches,
                FormatMatch {
                    id: FormatId::SourceMap,
                    label: "JavaScript Source Map (v3)".to_string(),
                    confidence: ConfidenceBps::CERTAIN,
                    evidence: vec![
                        "Valid JSON object with version=3 and mappings/sections".to_string(),
                    ],
                    details,
                },
            );
            return;
        }
        if trimmed.contains("\"version\"")
            && (trimmed.contains("\"mappings\"") || trimmed.contains("\"sections\""))
            && trimmed.contains("\"sources\"")
        {
            add_match(
                matches,
                FormatMatch {
                    id: FormatId::SourceMap,
                    label: "JavaScript Source Map (v3)".to_string(),
                    confidence: ConfidenceBps::STRONG,
                    evidence: vec![
                        "JSON prefix contains Source Map keys (version/sources/mappings)"
                            .to_string(),
                    ],
                    details: BTreeMap::new(),
                },
            );
            return;
        }
        // Generic JSON object — do not misclassify as JavaScript.
        return;
    }

    // JavaScript structural heuristics
    let mut js_evidence = Vec::new();
    if trimmed.starts_with("#!/usr/bin/env node")
        || trimmed.starts_with("#!/usr/bin/env bun")
        || trimmed.starts_with("#!/usr/bin/env deno")
    {
        js_evidence.push("JavaScript runtime shebang".to_string());
    }
    if trimmed.contains("//# sourceMappingURL=") || trimmed.contains("//@ sourceMappingURL=") {
        js_evidence.push("sourceMappingURL pragma".to_string());
    }
    if trimmed.contains("\"use strict\"") || trimmed.contains("'use strict'") {
        js_evidence.push("'use strict' directive".to_string());
    }
    if trimmed.contains("module.exports") || trimmed.contains("Object.defineProperty(exports") {
        js_evidence.push("CommonJS module exports pattern".to_string());
    }
    if trimmed.contains("export default ")
        || trimmed.contains("export function ")
        || trimmed.contains("export const ")
        || trimmed.contains("import {")
    {
        js_evidence.push("ES module import/export syntax".to_string());
    }
    if (trimmed.contains("function ") || trimmed.contains("=>"))
        && (trimmed.contains("const ") || trimmed.contains("let ") || trimmed.contains("var "))
    {
        js_evidence.push("JavaScript function/binding syntax".to_string());
    }

    if !js_evidence.is_empty() {
        let confidence = if js_evidence.len() >= 2 {
            ConfidenceBps::STRONG
        } else {
            ConfidenceBps::MEDIUM
        };
        add_match(
            matches,
            FormatMatch {
                id: FormatId::JavaScript,
                label: "JavaScript Source".to_string(),
                confidence,
                evidence: js_evidence,
                details: BTreeMap::new(),
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disambiguates_macho_universal_vs_java_class() {
        // Java classfile: CAFEBABE + minor 0 + major 65 (Java 21)
        let java_bytes = [0xCA, 0xFE, 0xBA, 0xBE, 0x00, 0x00, 0x00, 0x41];
        let java_rep = detect_bytes("Main.bin", &java_bytes, &[], 8);
        assert_eq!(
            java_rep.matches.first().map(|m| m.id),
            Some(FormatId::JavaClass)
        );

        // Mach-O Universal: CAFEBABE + nfat_arch = 2 + two fat_arch entries
        let mut fat = Vec::new();
        fat.extend_from_slice(&0xCAFE_BABEu32.to_be_bytes());
        fat.extend_from_slice(&2u32.to_be_bytes());
        // arch 0: x86_64
        fat.extend_from_slice(&0x0100_0007u32.to_be_bytes());
        fat.extend_from_slice(&[0u8; 16]);
        // arch 1: aarch64
        fat.extend_from_slice(&0x0100_000Cu32.to_be_bytes());
        fat.extend_from_slice(&[0u8; 16]);

        let fat_rep = detect_bytes("universal.bin", &fat, &[], 48);
        assert_eq!(
            fat_rep.matches.first().map(|m| m.id),
            Some(FormatId::MachOUniversal)
        );
    }

    #[test]
    fn detects_wasm_hermes_unity_qt_swf_lua_and_archives() {
        let wasm = b"\x00asm\x01\x00\x00\x00";
        assert_eq!(
            detect_bytes("mod", wasm, &[], 8)
                .matches
                .first()
                .map(|m| m.id),
            Some(FormatId::Wasm)
        );

        let mut hermes = HERMES_MAGIC.to_vec();
        hermes.extend_from_slice(&96u32.to_le_bytes());
        assert_eq!(
            detect_bytes("bundle", &hermes, &[], 12)
                .matches
                .first()
                .map(|m| m.id),
            Some(FormatId::Hermes)
        );

        let unity = b"UnityFS\x00\x00\x00\x00\x07";
        assert_eq!(
            detect_bytes("asset", unity, &[], 12)
                .matches
                .first()
                .map(|m| m.id),
            Some(FormatId::UnityFs)
        );

        let qtrcc = b"qres\x00\x00\x00\x03";
        assert_eq!(
            detect_bytes("res", qtrcc, &[], 8)
                .matches
                .first()
                .map(|m| m.id),
            Some(FormatId::QtRcc)
        );

        let swf = b"CWS\x0a\x20\x00\x00\x00";
        assert_eq!(
            detect_bytes("anim", swf, &[], 8)
                .matches
                .first()
                .map(|m| m.id),
            Some(FormatId::Swf)
        );

        let lua = b"\x1bLua\x54\x00";
        assert_eq!(
            detect_bytes("chunk", lua, &[], 6)
                .matches
                .first()
                .map(|m| m.id),
            Some(FormatId::Lua)
        );

        let luajit = b"\x1bLJ\x02\x00";
        assert_eq!(
            detect_bytes("lj", luajit, &[], 5)
                .matches
                .first()
                .map(|m| m.id),
            Some(FormatId::LuaJit)
        );

        let zstd = [0x28, 0xB5, 0x2F, 0xFD, 0x00];
        assert_eq!(
            detect_bytes("blob", &zstd, &[], 5)
                .matches
                .first()
                .map(|m| m.id),
            Some(FormatId::Zstd)
        );
    }

    #[test]
    fn detects_apk_vs_jar_and_pyinstaller_and_sourcemap() {
        let apk_head = b"PK\x03\x04\x14\x00\x00\x00AndroidManifest.xml";
        let apk_rep = detect_bytes("app.bin", apk_head, b"META-INF/MANIFEST.MF", 2048);
        assert!(apk_rep.matches.iter().any(|m| m.id == FormatId::Zip));
        assert!(apk_rep.matches.iter().any(|m| m.id == FormatId::Apk));
        assert!(!apk_rep.matches.iter().any(|m| m.id == FormatId::Jar));
        assert_eq!(apk_rep.coverage, Coverage::Partial);

        let jar_head = b"PK\x03\x04\x14\x00\x00\x00META-INF/MANIFEST.MF";
        let jar_rep = detect_bytes("lib.bin", jar_head, &[], 32);
        assert!(jar_rep.matches.iter().any(|m| m.id == FormatId::Jar));

        let pyi_tail = b"payloadMEI\x0c\x0b\x0a\x0b\x0e\x00\x00";
        let pyi_rep = detect_bytes("app", b"MZ\x00\x00", pyi_tail, 1024);
        assert!(
            pyi_rep
                .matches
                .iter()
                .any(|m| m.id == FormatId::PyInstaller)
        );

        let sm = br#"{"version":3,"sources":["app.ts"],"mappings":"AAAA"}"#;
        let sm_rep = detect_bytes("bundle", sm, &[], u64::try_from(sm.len()).unwrap_or(0));
        assert_eq!(
            sm_rep.matches.first().map(|m| m.id),
            Some(FormatId::SourceMap)
        );
    }

    #[test]
    fn returns_unknown_for_unrecognized_bytes() {
        let rep = detect_bytes("mystery.dat", b"\x01\x02\x03\x04\x05\x06\x07\x08", &[], 8);
        assert_eq!(rep.matches.first().map(|m| m.id), Some(FormatId::Unknown));
        assert_eq!(rep.coverage, Coverage::Unknown);
    }
}
