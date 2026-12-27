//! End-to-end integration tests exercising the full `decomp-io` + `decomp-core`
//! pipeline on deterministic synthetic fixtures written to temporary directories.

use std::error::Error;
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use decomp_core::budget::{BudgetTracker, ExtractionLimits};
use decomp_core::coverage::{Coverage, FindingSeverity};
use decomp_core::detect::{DetectionReport, FormatId};
use decomp_core::diff::diff_file_trees;
use decomp_core::formats::inspect_electron_fuses;
use decomp_core::js_graph::{JsApplicationGraph, JsNodeKind};
use decomp_core::native_meta::{NativeKind, inspect_native_bytes};
use decomp_io::pipeline::{OpenOptions, collect_tree_digests, identify_path, open_path};
use decomp_io::unpack::unpack_zip_slice;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

type TestResult = Result<(), Box<dyn Error>>;

static NEXT_TMP_ID: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Result<Self, Box<dyn Error>> {
        let seq = NEXT_TMP_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "decompilator-rs-it-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir)?;
        Ok(Self { path: dir })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn build_zip_bytes(entries: &[(&str, &[u8])]) -> Result<Vec<u8>, Box<dyn Error>> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for &(name, data) in entries {
            writer.start_file(name, opts)?;
            writer.write_all(data)?;
        }
        writer.finish()?;
    }
    Ok(cursor.into_inner())
}

fn build_crx3_bytes(zip_payload: &[u8]) -> Result<Vec<u8>, Box<dyn Error>> {
    let header_proto = [0x0A_u8; 16];
    let header_len = u32::try_from(header_proto.len())?;
    let mut out = Vec::with_capacity(12 + header_proto.len() + zip_payload.len());
    out.extend_from_slice(b"Cr24");
    out.extend_from_slice(&3_u32.to_le_bytes());
    out.extend_from_slice(&header_len.to_le_bytes());
    out.extend_from_slice(&header_proto);
    out.extend_from_slice(zip_payload);
    Ok(out)
}

fn build_asar_bytes(app_txt: &[u8], meta_json: &[u8]) -> Result<Vec<u8>, Box<dyn Error>> {
    let header_value = serde_json::json!({
        "files": {
            "config": {
                "files": {
                    "meta.json": {
                        "offset": app_txt.len().to_string(),
                        "size": meta_json.len(),
                    }
                }
            },
            "src": {
                "files": {
                    "app.txt": {
                        "offset": "0",
                        "size": app_txt.len(),
                    }
                }
            }
        }
    });
    let header_json = serde_json::to_string(&header_value)?;
    let json_bytes = header_json.as_bytes();
    let json_len = u32::try_from(json_bytes.len())?;
    let aligned_json = (json_bytes.len() + 3) & !3;
    let pad_len = aligned_json - json_bytes.len();
    let header_payload_size = u32::try_from(4 + aligned_json)?;
    let header_pickle_size = u32::try_from(4 + 4 + aligned_json)?;

    let mut out = Vec::with_capacity(16 + aligned_json + app_txt.len() + meta_json.len());
    out.extend_from_slice(&4_u32.to_le_bytes());
    out.extend_from_slice(&header_pickle_size.to_le_bytes());
    out.extend_from_slice(&header_payload_size.to_le_bytes());
    out.extend_from_slice(&json_len.to_le_bytes());
    out.extend_from_slice(json_bytes);
    out.resize(out.len() + pad_len, 0);
    out.extend_from_slice(app_txt);
    out.extend_from_slice(meta_json);
    Ok(out)
}

fn build_godot_pck_v2_bytes(entries: &[(&str, &[u8])]) -> Result<Vec<u8>, Box<dyn Error>> {
    let mut table = Vec::new();
    let mut rel_offset: u64 = 0;
    for &(path, payload) in entries {
        let path_bytes = path.as_bytes();
        let path_len = u32::try_from(path_bytes.len())?;
        let payload_len = u64::try_from(payload.len())?;
        table.extend_from_slice(&path_len.to_le_bytes());
        table.extend_from_slice(path_bytes);
        table.extend_from_slice(&rel_offset.to_le_bytes());
        table.extend_from_slice(&payload_len.to_le_bytes());
        table.extend_from_slice(&[0_u8; 16]); // MD5 digest
        table.extend_from_slice(&0_u32.to_le_bytes()); // format v2 entry flags
        rel_offset = rel_offset
            .checked_add(payload_len)
            .ok_or("Godot PCK payload offset overflow")?;
    }

    let file_count = u32::try_from(entries.len())?;
    let file_base = u64::try_from(96 + 4 + table.len())?;

    let mut out = Vec::with_capacity(100 + table.len());
    out.extend_from_slice(b"GDPC");
    out.extend_from_slice(&2_u32.to_le_bytes()); // format v2
    out.extend_from_slice(&4_u32.to_le_bytes()); // Godot major
    out.extend_from_slice(&2_u32.to_le_bytes()); // Godot minor
    out.extend_from_slice(&1_u32.to_le_bytes()); // Godot patch
    out.extend_from_slice(&0_u32.to_le_bytes()); // flags (unencrypted)
    out.extend_from_slice(&file_base.to_le_bytes());
    out.extend_from_slice(&[0_u8; 64]); // 16 reserved u32s
    out.extend_from_slice(&file_count.to_le_bytes());
    out.extend_from_slice(&table);
    for &(_, payload) in entries {
        out.extend_from_slice(payload);
    }
    Ok(out)
}

fn build_synthetic_pe64_clr_with_fuses() -> Vec<u8> {
    let pe_off: usize = 0x80;
    let coff_off: usize = pe_off + 4;
    let opt_off: usize = coff_off + 20;
    let opt_size: usize = 240;
    let sec_off: usize = opt_off + opt_size;
    let mut buf = vec![0_u8; sec_off + 40];

    // DOS header + e_lfanew
    buf[0..2].copy_from_slice(b"MZ");
    buf[0x3C..0x40].copy_from_slice(&0x80_u32.to_le_bytes());

    // PE signature + COFF header (x86_64, 1 section, 240-byte PE32+ optional header)
    buf[pe_off..pe_off + 4].copy_from_slice(b"PE\0\0");
    buf[coff_off..coff_off + 2].copy_from_slice(&0x8664_u16.to_le_bytes());
    buf[coff_off + 2..coff_off + 4].copy_from_slice(&1_u16.to_le_bytes());
    buf[coff_off + 16..coff_off + 18].copy_from_slice(&240_u16.to_le_bytes());

    // PE32+ optional header: magic 0x020b, ASLR + DEP + CFG, 16 data dirs, CLR dir[14]
    buf[opt_off..opt_off + 2].copy_from_slice(&0x020B_u16.to_le_bytes());
    let dll_chars: u16 = 0x0040 | 0x0100 | 0x4000;
    buf[opt_off + 70..opt_off + 72].copy_from_slice(&dll_chars.to_le_bytes());
    buf[opt_off + 108..opt_off + 112].copy_from_slice(&16_u32.to_le_bytes());
    let clr_dir_off = opt_off + 112 + 14 * 8;
    buf[clr_dir_off..clr_dir_off + 4].copy_from_slice(&0x2000_u32.to_le_bytes());
    buf[clr_dir_off + 4..clr_dir_off + 8].copy_from_slice(&0x48_u32.to_le_bytes());

    // First section header
    buf[sec_off..sec_off + 8].copy_from_slice(b".text\0\0\0");

    // Append Electron v1 fuse sentinel block
    buf.extend_from_slice(b"dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX");
    buf.push(1); // version 1
    buf.push(8); // 8 fuses
    buf.extend_from_slice(b"11011000");
    buf
}

fn build_synthetic_elf64_hardened() -> Vec<u8> {
    const EHDR_LEN: usize = 64;
    const PHDR_LEN: usize = 56;
    const PHDR_COUNT: usize = 3;
    const DYN_OFF: usize = EHDR_LEN + PHDR_LEN * PHDR_COUNT;
    const DYN_OFF_U64: u64 = 232;
    const DYN_LEN: usize = 32;
    const DYN_LEN_U64: u64 = 32;
    let mut buf = vec![0_u8; DYN_OFF + DYN_LEN];

    // ELF64 little-endian PIE x86_64 header
    buf[0..4].copy_from_slice(b"\x7fELF");
    buf[4] = 2; // ELFCLASS64
    buf[5] = 1; // ELFDATA2LSB
    buf[6] = 1; // EV_CURRENT
    buf[16..18].copy_from_slice(&3_u16.to_le_bytes()); // ET_DYN (PIE)
    buf[18..20].copy_from_slice(&62_u16.to_le_bytes()); // EM_X86_64
    buf[32..40].copy_from_slice(&64_u64.to_le_bytes()); // e_phoff
    buf[54..56].copy_from_slice(&56_u16.to_le_bytes()); // e_phentsize
    buf[56..58].copy_from_slice(&3_u16.to_le_bytes()); // e_phnum
    buf[58..60].copy_from_slice(&64_u16.to_le_bytes()); // e_shentsize

    // PHDR 0: PT_GNU_STACK (RW, non-executable => NX enabled)
    let p0 = EHDR_LEN;
    buf[p0..p0 + 4].copy_from_slice(&0x6474_E551_u32.to_le_bytes());
    buf[p0 + 4..p0 + 8].copy_from_slice(&6_u32.to_le_bytes());

    // PHDR 1: PT_GNU_RELRO
    let p1 = EHDR_LEN + PHDR_LEN;
    buf[p1..p1 + 4].copy_from_slice(&0x6474_E552_u32.to_le_bytes());

    // PHDR 2: PT_DYNAMIC pointing to DT_BIND_NOW + DT_NULL (Full RELRO)
    let p2 = EHDR_LEN + PHDR_LEN * 2;
    buf[p2..p2 + 4].copy_from_slice(&2_u32.to_le_bytes());
    buf[p2 + 8..p2 + 16].copy_from_slice(&DYN_OFF_U64.to_le_bytes());
    buf[p2 + 32..p2 + 40].copy_from_slice(&DYN_LEN_U64.to_le_bytes());

    // Dynamic entries: DT_BIND_NOW (24), DT_NULL (0)
    buf[DYN_OFF..DYN_OFF + 8].copy_from_slice(&24_u64.to_le_bytes());
    buf[DYN_OFF + 16..DYN_OFF + 24].copy_from_slice(&0_u64.to_le_bytes());
    buf
}

#[test]
fn end_to_end_zip_and_js_architecture_graph() -> TestResult {
    let tmp = TempDirGuard::new("zip-js-graph")?;
    let main_js = br#"
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const child_process = require('child_process');

function createMainWindow() {
  const mainWin = new BrowserWindow({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  return mainWin;
}

ipcMain.handle('vault:unlock', async () => {
  child_process.spawn('openssl', ['version']);
  return fetch("https://api.example.com/v1");
});
"#;
    let preload_js = br#"
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopApi', {
  unlock: () => ipcRenderer.invoke('vault:unlock'),
});
"#;

    let zip_bytes = build_zip_bytes(&[("main.js", main_js), ("preload.js", preload_js)])?;
    let zip_path = tmp.path().join("electron-app.zip");
    fs::write(&zip_path, &zip_bytes)?;

    let opts = OpenOptions {
        deep: false,
        cache_dir: tmp.path().join("cache"),
        limits: ExtractionLimits::default(),
    };
    let outcome = open_path(&zip_path, &opts)?;

    assert_eq!(outcome.layers_opened, 1);
    assert_eq!(outcome.files_extracted, 2);
    assert_eq!(outcome.coverage, Coverage::Complete);
    assert!(outcome.limitations.is_empty());
    assert!(outcome.index_md.is_file());

    let report_path = outcome.cache_dir.join("report.json");
    assert!(report_path.is_file());
    let report: DetectionReport = serde_json::from_str(&fs::read_to_string(&report_path)?)?;
    assert!(report.matches.iter().any(|m| m.id == FormatId::Zip));

    let arch_md_path = outcome
        .architecture_md
        .as_ref()
        .ok_or("expected ARCHITECTURE.md to be generated")?;
    assert!(arch_md_path.is_file());
    let arch_json_path = outcome.cache_dir.join("architecture.json");
    assert!(arch_json_path.is_file());

    let index_text = fs::read_to_string(&outcome.index_md)?;
    assert!(index_text.contains("ARCHITECTURE.md"));
    assert!(index_text.contains("report.json"));

    let arch_md = fs::read_to_string(arch_md_path)?;
    assert!(arch_md.contains("vault:unlock"));
    assert!(arch_md.contains("https://api.example.com/v1"));
    assert!(arch_md.contains("desktopApi"));
    assert!(arch_md.contains("openssl"));

    let graph: JsApplicationGraph = serde_json::from_str(&fs::read_to_string(&arch_json_path)?)?;
    assert_eq!(graph.files_scanned, 2);
    assert_eq!(graph.coverage, Coverage::Complete);
    assert!(
        graph
            .nodes
            .iter()
            .any(|n| n.kind == JsNodeKind::BrowserWindow && n.label == "mainWin")
    );
    assert!(
        graph
            .nodes
            .iter()
            .any(|n| n.kind == JsNodeKind::Preload && n.label == "preload.js")
    );
    assert!(
        graph
            .nodes
            .iter()
            .any(|n| n.kind == JsNodeKind::ContextBridgeApi && n.label == "desktopApi")
    );
    assert!(
        graph
            .nodes
            .iter()
            .any(|n| n.kind == JsNodeKind::IpcChannel && n.label == "vault:unlock")
    );
    assert!(
        graph
            .nodes
            .iter()
            .any(|n| n.kind == JsNodeKind::Endpoint && n.label == "https://api.example.com/v1")
    );
    assert!(
        graph
            .nodes
            .iter()
            .any(|n| n.kind == JsNodeKind::ChildProcess && n.label == "openssl")
    );

    Ok(())
}

#[test]
fn end_to_end_crx3_nested_deep_unpack() -> TestResult {
    let tmp = TempDirGuard::new("crx3-deep")?;
    let inner_zip = build_zip_bytes(&[("nested/secret.txt", b"deep-layer-payload")])?;
    let outer_zip = build_zip_bytes(&[
        (
            "manifest.json",
            br#"{"manifest_version":3,"name":"fixture"}"#,
        ),
        ("bundle/inner.zip", &inner_zip),
    ])?;
    let crx3_bytes = build_crx3_bytes(&outer_zip)?;

    let crx_path = tmp.path().join("extension.crx");
    fs::write(&crx_path, &crx3_bytes)?;

    let opts = OpenOptions {
        deep: true,
        cache_dir: tmp.path().join("cache"),
        limits: ExtractionLimits::default(),
    };
    let outcome = open_path(&crx_path, &opts)?;

    assert!(
        outcome
            .detection
            .matches
            .iter()
            .any(|m| m.id == FormatId::Crx)
    );
    assert!(outcome.layers_opened >= 2);
    assert_eq!(outcome.coverage, Coverage::Complete);
    assert!(outcome.limitations.is_empty());

    let inner_extracted = outcome
        .cache_dir
        .join("unpacked")
        .join("bundle")
        .join("inner.zip.unpacked")
        .join("nested")
        .join("secret.txt");
    assert!(inner_extracted.is_file());
    assert_eq!(fs::read(&inner_extracted)?, b"deep-layer-payload");

    Ok(())
}

#[test]
fn end_to_end_asar_and_godot_pck_unpack() -> TestResult {
    let tmp = TempDirGuard::new("asar-pck")?;

    // 1. Electron ASAR archive
    let asar_bytes = build_asar_bytes(b"hello-asar", br#"{"ok":true}"#)?;
    let asar_path = tmp.path().join("app.asar");
    fs::write(&asar_path, &asar_bytes)?;

    let asar_opts = OpenOptions {
        deep: false,
        cache_dir: tmp.path().join("cache-asar"),
        limits: ExtractionLimits::default(),
    };
    let asar_outcome = open_path(&asar_path, &asar_opts)?;
    assert!(
        asar_outcome
            .detection
            .matches
            .iter()
            .any(|m| m.id == FormatId::Asar)
    );
    assert_eq!(asar_outcome.layers_opened, 1);
    assert_eq!(asar_outcome.files_extracted, 2);
    assert_eq!(asar_outcome.coverage, Coverage::Complete);
    assert!(asar_outcome.limitations.is_empty());
    assert_eq!(
        fs::read(
            asar_outcome
                .cache_dir
                .join("unpacked")
                .join("src")
                .join("app.txt")
        )?,
        b"hello-asar"
    );
    assert_eq!(
        fs::read(
            asar_outcome
                .cache_dir
                .join("unpacked")
                .join("config")
                .join("meta.json")
        )?,
        br#"{"ok":true}"#
    );

    // 2. Godot PCK v2 archive
    let pck_bytes = build_godot_pck_v2_bytes(&[
        ("res://scenes/main.gd", b"extends Node\n"),
        ("res://data/config.cfg", b"[game]\nversion=1\n"),
    ])?;
    let pck_path = tmp.path().join("game.pck");
    fs::write(&pck_path, &pck_bytes)?;

    let pck_opts = OpenOptions {
        deep: false,
        cache_dir: tmp.path().join("cache-pck"),
        limits: ExtractionLimits::default(),
    };
    let pck_outcome = open_path(&pck_path, &pck_opts)?;
    assert!(
        pck_outcome
            .detection
            .matches
            .iter()
            .any(|m| m.id == FormatId::GodotPck)
    );
    assert_eq!(pck_outcome.layers_opened, 1);
    assert_eq!(pck_outcome.files_extracted, 2);
    assert_eq!(pck_outcome.coverage, Coverage::Complete);
    assert!(pck_outcome.limitations.is_empty());
    assert_eq!(
        fs::read(
            pck_outcome
                .cache_dir
                .join("unpacked")
                .join("scenes")
                .join("main.gd")
        )?,
        b"extends Node\n"
    );
    assert_eq!(
        fs::read(
            pck_outcome
                .cache_dir
                .join("unpacked")
                .join("data")
                .join("config.cfg")
        )?,
        b"[game]\nversion=1\n"
    );

    Ok(())
}

#[test]
fn end_to_end_malicious_pickle_and_gguf_identify() -> TestResult {
    let tmp = TempDirGuard::new("pickle-gguf")?;

    // 1. GGUF v3 header (24 bytes)
    let mut gguf = Vec::with_capacity(24);
    gguf.extend_from_slice(b"GGUF");
    gguf.extend_from_slice(&3_u32.to_le_bytes());
    gguf.extend_from_slice(&12_u64.to_le_bytes());
    gguf.extend_from_slice(&5_u64.to_le_bytes());
    let gguf_path = tmp.path().join("weights.gguf");
    fs::write(&gguf_path, &gguf)?;

    let gguf_report = identify_path(&gguf_path)?;
    assert_eq!(gguf_report.coverage, Coverage::Complete);
    let gguf_match = gguf_report
        .matches
        .first()
        .ok_or("expected GGUF format match")?;
    assert_eq!(gguf_match.id, FormatId::Gguf);
    assert_eq!(
        gguf_match.details.get("version").map(String::as_str),
        Some("3")
    );
    assert_eq!(
        gguf_match.details.get("tensor_count").map(String::as_str),
        Some("12")
    );
    assert_eq!(
        gguf_match.details.get("metadata_count").map(String::as_str),
        Some("5")
    );

    // 2. Malicious Python Pickle v4 invoking os.system("id")
    let mut pkl = Vec::new();
    pkl.extend_from_slice(&[0x80, 0x04]); // PROTO 4
    pkl.push(0x63); // GLOBAL
    pkl.extend_from_slice(b"os\nsystem\n");
    pkl.extend_from_slice(&[0x8C, 0x02, b'i', b'd']); // SHORT_BINUNICODE "id"
    pkl.push(0x85); // TUPLE1
    pkl.push(0x52); // REDUCE
    pkl.push(0x2E); // STOP
    let pkl_path = tmp.path().join("payload.pkl");
    fs::write(&pkl_path, &pkl)?;

    let pkl_report = identify_path(&pkl_path)?;
    assert_eq!(pkl_report.coverage, Coverage::Complete);
    assert_eq!(
        pkl_report.matches.first().map(|m| m.id),
        Some(FormatId::Pickle)
    );
    assert!(
        pkl_report.findings.iter().any(|f| {
            f.severity == FindingSeverity::High && f.code == "pickle_dangerous_global"
        })
    );

    Ok(())
}

#[test]
fn end_to_end_native_pe_and_elf_hardening_and_fuses() -> TestResult {
    let tmp = TempDirGuard::new("native-hardening")?;

    // 1. Synthetic PE32+ with ASLR, DEP, CFG, .NET CLR, and Electron fuses
    let pe_bytes = build_synthetic_pe64_clr_with_fuses();
    let pe_path = tmp.path().join("electron_dotnet.exe");
    fs::write(&pe_path, &pe_bytes)?;

    let pe_meta = inspect_native_bytes(&pe_bytes).ok_or("expected PE native metadata")?;
    assert_eq!(pe_meta.kind, NativeKind::Pe);
    assert_eq!(pe_meta.arch, "x86_64");
    assert_eq!(pe_meta.bits, 64);
    assert!(pe_meta.is_dotnet);
    assert_eq!(pe_meta.hardening.aslr_or_pie, Some(true));
    assert_eq!(pe_meta.hardening.nx_or_dep, Some(true));
    assert_eq!(pe_meta.hardening.cfg, Some(true));

    let fuses = inspect_electron_fuses(&pe_bytes).ok_or("expected Electron fuse report")?;
    assert_eq!(fuses.version, 1);
    assert_eq!(fuses.coverage, Coverage::Complete);
    assert_eq!(fuses.fuses.get("RunAsNode"), Some(&true));
    assert_eq!(
        fuses.fuses.get("EnableNodeCliInspectArguments"),
        Some(&true)
    );
    assert_eq!(fuses.fuses.get("OnlyLoadAppFromAsar"), Some(&false));
    assert!(
        fuses
            .findings
            .iter()
            .any(|f| f.code == "electron_fuse_run_as_node")
    );

    let pe_report = identify_path(&pe_path)?;
    assert!(pe_report.matches.iter().any(|m| m.id == FormatId::Pe));
    assert!(pe_report.matches.iter().any(|m| m.id == FormatId::DotNet));
    assert!(
        pe_report
            .findings
            .iter()
            .any(|f| f.code == "electron_fuses_present")
    );
    assert!(
        pe_report
            .findings
            .iter()
            .any(|f| f.code == "electron_fuse_run_as_node")
    );

    // 2. Synthetic ELF64 with PIE, NX stack, and Full RELRO
    let elf_bytes = build_synthetic_elf64_hardened();
    let elf_path = tmp.path().join("service.elf");
    fs::write(&elf_path, &elf_bytes)?;

    let elf_meta = inspect_native_bytes(&elf_bytes).ok_or("expected ELF native metadata")?;
    assert_eq!(elf_meta.kind, NativeKind::Elf);
    assert_eq!(elf_meta.arch, "x86_64");
    assert_eq!(elf_meta.bits, 64);
    assert_eq!(elf_meta.hardening.aslr_or_pie, Some(true));
    assert_eq!(elf_meta.hardening.nx_or_dep, Some(true));
    assert_eq!(elf_meta.hardening.relro.as_deref(), Some("full"));

    let elf_report = identify_path(&elf_path)?;
    let elf_match = elf_report
        .matches
        .first()
        .ok_or("expected ELF format match")?;
    assert_eq!(elf_match.id, FormatId::Elf);
    assert_eq!(
        elf_match.details.get("relro").map(String::as_str),
        Some("full")
    );
    assert_eq!(
        elf_match.details.get("aslr_or_pie").map(String::as_str),
        Some("true")
    );
    assert_eq!(
        elf_match.details.get("nx_or_dep").map(String::as_str),
        Some("true")
    );

    Ok(())
}

#[test]
fn end_to_end_tree_diff_and_hostile_zip_path_rejection() -> TestResult {
    let tmp = TempDirGuard::new("diff-hostile-zip")?;

    // 1. File-tree digest collection and deterministic diffing
    let left_dir = tmp.path().join("tree-left");
    let right_dir = tmp.path().join("tree-right");
    fs::create_dir_all(left_dir.join("sub"))?;
    fs::create_dir_all(right_dir.join("sub"))?;

    fs::write(left_dir.join("same.txt"), b"identical")?;
    fs::write(left_dir.join("sub").join("changed.txt"), b"version-1")?;
    fs::write(left_dir.join("removed.txt"), b"obsolete")?;

    fs::write(right_dir.join("same.txt"), b"identical")?;
    fs::write(
        right_dir.join("sub").join("changed.txt"),
        b"version-2-updated",
    )?;
    fs::write(right_dir.join("sub").join("added.txt"), b"brand-new")?;

    let left_digests = collect_tree_digests(&left_dir)?;
    let right_digests = collect_tree_digests(&right_dir)?;
    let diff = diff_file_trees(&left_digests, &right_digests);

    assert_eq!(diff.coverage, Coverage::Complete);
    assert_eq!(diff.unchanged, 1);
    assert_eq!(diff.modified, vec!["sub/changed.txt".to_string()]);
    assert_eq!(diff.added, vec!["sub/added.txt".to_string()]);
    assert_eq!(diff.removed, vec!["removed.txt".to_string()]);

    // 2. Hostile ZIP path traversal and Windows reserved device name rejection
    let hostile_zip = build_zip_bytes(&[
        ("../escape.txt", b"should-never-escape"),
        ("CON.txt", b"dos-reserved-device"),
        ("safe/hello.txt", b"safe-ok"),
    ])?;

    let sandbox_root = tmp.path().join("sandbox");
    let out_dir = sandbox_root.join("out");
    fs::create_dir_all(&sandbox_root)?;

    let mut tracker = BudgetTracker::new(ExtractionLimits::default());
    let summary = unpack_zip_slice(&hostile_zip, &out_dir, &mut tracker)?;

    assert_eq!(summary.files_extracted, 1);
    assert_eq!(summary.bytes_extracted, 7);
    assert_eq!(summary.limitations.len(), 2);
    assert!(
        summary
            .limitations
            .iter()
            .all(|lim| lim.code == "rejected_unsafe_entry_path")
    );
    assert_eq!(
        fs::read(out_dir.join("safe").join("hello.txt"))?,
        b"safe-ok"
    );
    assert!(!sandbox_root.join("escape.txt").exists());
    assert!(!out_dir.join("CON.txt").exists());

    // Confirm zero unexpected sibling files were created outside out_dir
    let mut sandbox_children = Vec::new();
    for entry_res in fs::read_dir(&sandbox_root)? {
        let entry = entry_res?;
        sandbox_children.push(entry.file_name().to_string_lossy().into_owned());
    }
    assert_eq!(sandbox_children, vec!["out".to_string()]);

    // Also verify end-to-end open_path records partial coverage and blocks escapes
    let hostile_zip_path = tmp.path().join("hostile.zip");
    fs::write(&hostile_zip_path, &hostile_zip)?;
    let opts = OpenOptions {
        deep: false,
        cache_dir: tmp.path().join("cache-hostile"),
        limits: ExtractionLimits::default(),
    };
    let outcome = open_path(&hostile_zip_path, &opts)?;
    assert_eq!(outcome.coverage, Coverage::Partial);
    assert_eq!(outcome.files_extracted, 1);
    assert_eq!(
        outcome
            .limitations
            .iter()
            .filter(|lim| lim.code == "rejected_unsafe_entry_path")
            .count(),
        2
    );
    assert!(!outcome.cache_dir.join("escape.txt").exists());

    Ok(())
}
