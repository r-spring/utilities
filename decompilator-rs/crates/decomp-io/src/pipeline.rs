//! High-level static identification, recursive unpacking, JS graph generation,
//! and directory digest collection pipeline.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use decomp_core::budget::{BudgetTracker, BudgetViolation, ExtractionLimits};
use decomp_core::coverage::{Coverage, Finding, FindingSeverity, Limitation};
use decomp_core::detect::{DetectionReport, FormatId, detect_bytes};
use decomp_core::diff::FileDigest;
use decomp_core::js_graph::{analyze_js_sources, render_architecture_markdown};
use serde::{Deserialize, Serialize};

use crate::cache::{CacheRoot, sha256_file, write_index_markdown};
use crate::unpack::{
    UnpackSummary, unpack_asar_bytes, unpack_crx_bytes, unpack_godot_pck_bytes, unpack_zip_slice,
};

/// Default head/tail sample size for format identification (64 KiB each).
const IDENTIFY_SAMPLE_BYTES: usize = 64 * 1024;
/// Maximum input archive size read into memory for built-in unpacking (256 MiB).
const MAX_CONTAINER_READ_BYTES: u64 = 256 * 1024 * 1024;
/// Maximum number of extracted JS/TS files scanned for `ARCHITECTURE.md`.
const MAX_JS_SCAN_FILES: usize = 256;
/// Maximum byte size of a single extracted JS/TS file scanned for `ARCHITECTURE.md` (2 MiB).
const MAX_JS_FILE_BYTES: u64 = 2 * 1024 * 1024;

/// Configuration options for [`open_path`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenOptions {
    /// Whether to recursively unpack nested containers up to `limits.max_depth`.
    pub deep: bool,
    /// Root directory for content-addressed SHA-256 cache entries.
    pub cache_dir: PathBuf,
    /// Extraction byte, file count, depth, and compression-ratio safety limits.
    pub limits: ExtractionLimits,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            deep: false,
            cache_dir: std::env::temp_dir().join("decompilator-rs-cache"),
            limits: ExtractionLimits::default(),
        }
    }
}

/// Complete structured result returned by [`open_path`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenOutcome {
    /// Lowercase hex SHA-256 digest of the input target file.
    pub sha256: String,
    /// Content-addressed cache directory created for this target.
    pub cache_dir: PathBuf,
    /// Path to the generated `INDEX.md` entrypoint summary.
    pub index_md: PathBuf,
    /// Path to `ARCHITECTURE.md` when extracted JS/TS sources were analyzed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub architecture_md: Option<PathBuf>,
    /// Format identification report for the top-level target.
    pub detection: DetectionReport,
    /// Total files extracted across all opened layers.
    pub files_extracted: u64,
    /// Total bytes written across all opened layers.
    pub bytes_extracted: u64,
    /// Number of archive/container layers successfully opened.
    pub layers_opened: usize,
    /// Honest coverage status for the unpacking pipeline.
    pub coverage: Coverage,
    /// Explicit limitations accumulated across detection, unpacking, and analysis.
    pub limitations: Vec<Limitation>,
}

/// Reads up to `head_cap` bytes from the start and `tail_cap` bytes from the end
/// of `path`, returning `(head, tail, total_file_size)`.
pub fn read_head_tail(
    path: &Path,
    head_cap: usize,
    tail_cap: usize,
) -> Result<(Vec<u8>, Vec<u8>, u64), String> {
    let mut file =
        File::open(path).map_err(|e| format!("failed to open {}: {e}", path.display()))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("failed to stat {}: {e}", path.display()))?;
    let total_len = meta.len();

    let head_to_read = usize::try_from(total_len).unwrap_or(head_cap).min(head_cap);
    let mut head = vec![0_u8; head_to_read];
    if head_to_read > 0 {
        let actual = read_exact_or_eof(&mut file, &mut head)
            .map_err(|e| format!("failed reading head of {}: {e}", path.display()))?;
        head.truncate(actual);
    }

    let head_u64 = u64::try_from(head.len()).unwrap_or(u64::MAX);
    let tail = if tail_cap > 0 && total_len > head_u64 {
        let tail_cap_u64 = u64::try_from(tail_cap).unwrap_or(u64::MAX);
        let tail_start = total_len.saturating_sub(tail_cap_u64);
        let tail_len = usize::try_from(total_len.saturating_sub(tail_start))
            .unwrap_or(tail_cap)
            .min(tail_cap);
        file.seek(SeekFrom::Start(tail_start))
            .map_err(|e| format!("failed seeking tail of {}: {e}", path.display()))?;
        let mut buf = vec![0_u8; tail_len];
        let actual = read_exact_or_eof(&mut file, &mut buf)
            .map_err(|e| format!("failed reading tail of {}: {e}", path.display()))?;
        buf.truncate(actual);
        buf
    } else {
        Vec::new()
    };

    Ok((head, tail, total_len))
}

/// Identifies a file's format using bounded head/tail sampling and pure `decomp_core::detect_bytes`.
pub fn identify_path(path: &Path) -> Result<DetectionReport, String> {
    let (head, tail, total_len) =
        read_head_tail(path, IDENTIFY_SAMPLE_BYTES, IDENTIFY_SAMPLE_BYTES)?;
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("target");
    let mut report = detect_bytes(file_name, &head, &tail, total_len);
    detect_thin_pe_launcher(path, total_len, &mut report);
    Ok(report)
}

/// Detects Windows thin `.exe` launchers that simply load a large companion `.dll` beside them.
fn detect_thin_pe_launcher(path: &Path, total_len: u64, report: &mut DetectionReport) {
    const MAX_LAUNCHER_BYTES: u64 = 512 * 1024;
    if total_len == 0 || total_len > MAX_LAUNCHER_BYTES {
        return;
    }
    let is_plain_pe = report.matches.first().map(|m| m.id) == Some(FormatId::Pe);
    if !is_plain_pe {
        return;
    }
    let Some(parent) = path.parent() else {
        return;
    };
    let stem_lower = path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    let mut best_dll: Option<(String, u64)> = None;
    let min_dll_size = total_len.saturating_mul(4).max(MAX_LAUNCHER_BYTES);
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let is_dll = p
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("dll"));
        if !is_dll {
            continue;
        }
        let Ok(meta) = fs::metadata(&p) else {
            continue;
        };
        let dll_len = meta.len();
        let dll_stem = p
            .file_stem()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();
        let same_stem = !stem_lower.is_empty() && dll_stem == stem_lower;
        if same_stem || dll_len >= min_dll_size {
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("companion.dll")
                .to_string();
            let replace = match &best_dll {
                None => true,
                Some((_, best_len)) => same_stem || dll_len > *best_len,
            };
            if replace {
                best_dll = Some((name, dll_len));
            }
        }
    }
    if let Some((dll_name, dll_len)) = best_dll {
        report.findings.push(Finding::new(
            FindingSeverity::Info,
            "thin_pe_launcher",
            format!(
                "Small PE executable ({total_len} bytes) sits next to large companion DLL `{dll_name}` ({dll_len} bytes); decompile `{dll_name}` for the real application logic."
            ),
            Some(dll_name),
        ));
    }
}

/// Hashes, identifies, safely unpacks, and indexes `path` into the configured SHA-256 cache.
pub fn open_path(path: &Path, opts: &OpenOptions) -> Result<OpenOutcome, String> {
    let sha256 = sha256_file(path)?;
    let cache_root = CacheRoot::new(opts.cache_dir.clone());
    let entry_dir = cache_root.ensure_entry_dir(&sha256)?;
    let unpacked_dir = entry_dir.join("unpacked");

    let detection = identify_path(path)?;
    let report_json = serde_json::to_string_pretty(&detection)
        .map_err(|e| format!("failed to serialize detection report: {e}"))?;
    fs::write(entry_dir.join("report.json"), report_json.as_bytes())
        .map_err(|e| format!("failed to write report.json: {e}"))?;

    let mut tracker = BudgetTracker::new(opts.limits);
    let mut seen_digests: HashSet<String> = HashSet::new();
    seen_digests.insert(sha256.clone());

    let mut files_extracted: u64 = 0;
    let mut bytes_extracted: u64 = 0;
    let mut layers_opened: usize = 0;
    let mut limitations: Vec<Limitation> = Vec::new();

    if let Some(summary) = try_unpack_file(path, &unpacked_dir, &mut tracker, &mut limitations)? {
        layers_opened = layers_opened.saturating_add(1);
        files_extracted = files_extracted.saturating_add(summary.files_extracted);
        bytes_extracted = bytes_extracted.saturating_add(summary.bytes_extracted);
        limitations.extend(summary.limitations);

        if opts.deep {
            let mut queue: Vec<(PathBuf, u8)> = summary
                .extracted_paths
                .into_iter()
                .map(|p| (p, 1_u8))
                .collect();

            while let Some((child_path, depth)) = queue.pop() {
                if let Err(BudgetViolation::MaxDepthExceeded) = tracker.check_depth(depth) {
                    limitations.push(Limitation::with_recovery(
                        "max_depth_reached",
                        format!(
                            "Stopped recursive unpacking of {} at max_depth ({}).",
                            child_path.display(),
                            opts.limits.max_depth
                        ),
                        "Increase ExtractionLimits::max_depth if deeper layers are expected.",
                    ));
                    continue;
                }

                if !looks_like_supported_container(&child_path) {
                    continue;
                }

                let child_sha = match sha256_file(&child_path) {
                    Ok(h) => h,
                    Err(e) => {
                        limitations.push(Limitation::new(
                            "child_hash_failed",
                            format!(
                                "Could not hash nested candidate {}: {e}",
                                child_path.display()
                            ),
                        ));
                        continue;
                    }
                };
                if !seen_digests.insert(child_sha) {
                    limitations.push(Limitation::new(
                        "duplicate_nested_layer_skipped",
                        format!(
                            "Skipped already-seen nested container {} to prevent cycles.",
                            child_path.display()
                        ),
                    ));
                    continue;
                }

                let child_out = nested_layer_dir(&child_path);
                match try_unpack_file(&child_path, &child_out, &mut tracker, &mut limitations) {
                    Ok(Some(nested)) => {
                        layers_opened = layers_opened.saturating_add(1);
                        files_extracted = files_extracted.saturating_add(nested.files_extracted);
                        bytes_extracted = bytes_extracted.saturating_add(nested.bytes_extracted);
                        limitations.extend(nested.limitations);
                        let next_depth = depth.saturating_add(1);
                        for p in nested.extracted_paths {
                            queue.push((p, next_depth));
                        }
                    }
                    Ok(None) => {}
                    Err(err) => {
                        limitations.push(Limitation::new(
                            "nested_unpack_failed",
                            format!(
                                "Failed unpacking nested layer {}: {err}",
                                child_path.display()
                            ),
                        ));
                    }
                }
            }
        }
    }

    let architecture_md = if unpacked_dir.is_dir() {
        maybe_generate_js_architecture(&unpacked_dir, &entry_dir, &mut limitations)?
    } else {
        None
    };

    let has_arch_md = architecture_md.is_some();
    let index_md = write_index_markdown(
        &entry_dir,
        &detection,
        files_extracted,
        bytes_extracted,
        layers_opened,
        has_arch_md,
    )?;

    let coverage = if layers_opened == 0 && limitations.is_empty() {
        Coverage::Complete
    } else if !limitations.is_empty() {
        Coverage::Partial
    } else {
        Coverage::Complete
    };

    Ok(OpenOutcome {
        sha256,
        cache_dir: entry_dir,
        index_md,
        architecture_md,
        detection,
        files_extracted,
        bytes_extracted,
        layers_opened,
        coverage,
        limitations,
    })
}

/// Walks `dir` safely (skipping symlinks) and returns sorted [`FileDigest`] entries
/// suitable for `decomp_core::diff::diff_file_trees`.
pub fn collect_tree_digests(dir: &Path) -> Result<Vec<FileDigest>, String> {
    if !dir.is_dir() {
        return Err(format!("not a directory: {}", dir.display()));
    }
    let mut out = Vec::new();
    collect_tree_digests_inner(dir, dir, &mut out)?;
    out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(out)
}

fn collect_tree_digests_inner(
    root: &Path,
    current: &Path,
    out: &mut Vec<FileDigest>,
) -> Result<(), String> {
    let entries = fs::read_dir(current)
        .map_err(|e| format!("failed to read directory {}: {e}", current.display()))?;
    let mut paths: Vec<PathBuf> = Vec::new();
    for entry_res in entries {
        let entry = entry_res.map_err(|e| {
            format!(
                "failed to read directory entry in {}: {e}",
                current.display()
            )
        })?;
        let file_type = entry.file_type().map_err(|e| {
            format!(
                "failed to inspect file type of {}: {e}",
                entry.path().display()
            )
        })?;
        if file_type.is_symlink() {
            continue;
        }
        paths.push(entry.path());
    }
    paths.sort();

    for path in paths {
        if path.is_dir() {
            collect_tree_digests_inner(root, &path, out)?;
        } else if path.is_file() {
            let meta = fs::metadata(&path)
                .map_err(|e| format!("failed to stat {}: {e}", path.display()))?;
            let digest = sha256_file(&path)?;
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            out.push(FileDigest {
                rel_path: rel,
                sha256: digest,
                size: meta.len(),
            });
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BuiltinContainer {
    Zip,
    Crx,
    Asar,
    GodotPck,
}

fn classify_container_magic(head: &[u8], path: &Path) -> Option<BuiltinContainer> {
    if head.starts_with(b"Cr24") {
        return Some(BuiltinContainer::Crx);
    }
    if head.starts_with(b"GDPC") {
        return Some(BuiltinContainer::GodotPck);
    }
    if head.starts_with(b"PK\x03\x04")
        || head.starts_with(b"PK\x05\x06")
        || head.starts_with(b"PK\x07\x08")
    {
        return Some(BuiltinContainer::Zip);
    }
    // ASAR Chromium pickle header starts with u32(4), followed by header size fields and JSON `{"files":`
    if head.len() >= 16 && &head[0..4] == b"\x04\x00\x00\x00" {
        let ext_is_asar = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("asar"));
        let has_files_key = head[16..].windows(8).any(|w| w == b"\"files\":");
        if ext_is_asar || has_files_key {
            return Some(BuiltinContainer::Asar);
        }
    }
    None
}

fn looks_like_supported_container(path: &Path) -> bool {
    let Ok((head, _, _)) = read_head_tail(path, 256, 0) else {
        return false;
    };
    classify_container_magic(&head, path).is_some()
}

fn try_unpack_file(
    path: &Path,
    out_dir: &Path,
    tracker: &mut BudgetTracker,
    limitations: &mut Vec<Limitation>,
) -> Result<Option<UnpackSummary>, String> {
    let (head, _, total_len) = read_head_tail(path, 256, 0)?;
    let Some(kind) = classify_container_magic(&head, path) else {
        return Ok(None);
    };

    if total_len > MAX_CONTAINER_READ_BYTES {
        limitations.push(Limitation::with_recovery(
            "container_too_large_for_memory",
            format!(
                "Container {} ({total_len} bytes) exceeds built-in in-memory unpack cap ({MAX_CONTAINER_READ_BYTES} bytes).",
                path.display()
            ),
            "Unpack with an external streaming tool (e.g. 7z) or raise the container cap.",
        ));
        return Ok(None);
    }

    let bytes =
        fs::read(path).map_err(|e| format!("failed to read container {}: {e}", path.display()))?;
    let summary = match kind {
        BuiltinContainer::Zip => unpack_zip_slice(&bytes, out_dir, tracker)?,
        BuiltinContainer::Crx => unpack_crx_bytes(&bytes, out_dir, tracker)?,
        BuiltinContainer::Asar => unpack_asar_bytes(&bytes, out_dir, tracker)?,
        BuiltinContainer::GodotPck => unpack_godot_pck_bytes(&bytes, out_dir, tracker)?,
    };
    Ok(Some(summary))
}

fn nested_layer_dir(child_path: &Path) -> PathBuf {
    let name = child_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("layer");
    let folder_name = format!("{name}.unpacked");
    match child_path.parent() {
        Some(parent) => parent.join(folder_name),
        None => PathBuf::from(folder_name),
    }
}

fn maybe_generate_js_architecture(
    unpacked_dir: &Path,
    entry_dir: &Path,
    limitations: &mut Vec<Limitation>,
) -> Result<Option<PathBuf>, String> {
    let mut js_sources: Vec<(String, String)> = Vec::new();
    let mut skipped_oversize: u64 = 0;
    let mut capped = false;
    collect_js_sources(
        unpacked_dir,
        unpacked_dir,
        &mut js_sources,
        &mut skipped_oversize,
        &mut capped,
    )?;

    if skipped_oversize > 0 {
        limitations.push(Limitation::new(
            "js_scan_skipped_oversize",
            format!(
                "Skipped {skipped_oversize} JS/TS file(s) larger than {MAX_JS_FILE_BYTES} bytes during static architecture scan."
            ),
        ));
    }
    if capped {
        limitations.push(Limitation::new(
            "js_scan_file_cap_reached",
            format!("Capped static JS/TS architecture scan at {MAX_JS_SCAN_FILES} files."),
        ));
    }
    if js_sources.is_empty() {
        return Ok(None);
    }

    let borrowed: Vec<(&str, &str)> = js_sources
        .iter()
        .map(|(p, c)| (p.as_str(), c.as_str()))
        .collect();
    let graph = analyze_js_sources(&borrowed, MAX_JS_SCAN_FILES);
    let arch_md = render_architecture_markdown(&graph);
    let arch_json = serde_json::to_string_pretty(&graph)
        .map_err(|e| format!("failed to serialize architecture.json: {e}"))?;

    let arch_md_path = entry_dir.join("ARCHITECTURE.md");
    fs::write(&arch_md_path, arch_md.as_bytes())
        .map_err(|e| format!("failed to write {}: {e}", arch_md_path.display()))?;
    fs::write(entry_dir.join("architecture.json"), arch_json.as_bytes())
        .map_err(|e| format!("failed to write architecture.json: {e}"))?;

    Ok(Some(arch_md_path))
}

fn collect_js_sources(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, String)>,
    skipped_oversize: &mut u64,
    capped: &mut bool,
) -> Result<(), String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("failed to read directory {}: {e}", dir.display()))?;
    let mut paths: Vec<PathBuf> = Vec::new();
    for entry_res in entries {
        let entry = entry_res
            .map_err(|e| format!("failed to read directory entry in {}: {e}", dir.display()))?;
        let ft = entry.file_type().map_err(|e| {
            format!(
                "failed to inspect file type of {}: {e}",
                entry.path().display()
            )
        })?;
        if ft.is_symlink() {
            continue;
        }
        paths.push(entry.path());
    }
    paths.sort();

    for path in paths {
        if out.len() >= MAX_JS_SCAN_FILES {
            *capped = true;
            return Ok(());
        }
        if path.is_dir() {
            collect_js_sources(root, &path, out, skipped_oversize, capped)?;
        } else if path.is_file() && is_js_or_ts(&path) {
            let meta = fs::metadata(&path)
                .map_err(|e| format!("failed to stat {}: {e}", path.display()))?;
            if meta.len() > MAX_JS_FILE_BYTES {
                *skipped_oversize = skipped_oversize.saturating_add(1);
                continue;
            }
            let bytes =
                fs::read(&path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let text = String::from_utf8_lossy(&bytes).into_owned();
            out.push((rel, text));
        }
    }
    Ok(())
}

fn is_js_or_ts(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "js" | "mjs" | "cjs" | "ts"
    )
}

fn read_exact_or_eof(file: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0usize;
    while filled < buf.len() {
        let n = file.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled = filled.saturating_add(n);
    }
    Ok(filled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_head_tail_reads_small_and_large_files() -> Result<(), String> {
        let tmp_dir =
            std::env::temp_dir().join(format!("decomp-io-pipeline-test-{}", std::process::id()));
        fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
        let file_path = tmp_dir.join("sample.bin");
        fs::write(&file_path, b"0123456789abcdef").map_err(|e| e.to_string())?;

        let (head, tail, len) = read_head_tail(&file_path, 4, 4)?;
        assert_eq!(len, 16);
        assert_eq!(head, b"0123");
        assert_eq!(tail, b"cdef");

        let (full_head, empty_tail, full_len) = read_head_tail(&file_path, 64, 16)?;
        assert_eq!(full_len, 16);
        assert_eq!(full_head, b"0123456789abcdef");
        assert!(empty_tail.is_empty());

        let _ = fs::remove_dir_all(&tmp_dir);
        Ok(())
    }

    #[test]
    fn collect_tree_digests_returns_sorted_normalized_entries() -> Result<(), String> {
        let tmp_dir =
            std::env::temp_dir().join(format!("decomp-io-tree-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(tmp_dir.join("sub")).map_err(|e| e.to_string())?;
        fs::write(tmp_dir.join("z.txt"), b"zeta").map_err(|e| e.to_string())?;
        fs::write(tmp_dir.join("sub").join("a.txt"), b"alpha").map_err(|e| e.to_string())?;

        let digests = collect_tree_digests(&tmp_dir)?;
        assert_eq!(digests.len(), 2);
        assert_eq!(digests[0].rel_path, "sub/a.txt");
        assert_eq!(digests[0].size, 5);
        assert_eq!(digests[1].rel_path, "z.txt");
        assert_eq!(digests[1].size, 4);

        let _ = fs::remove_dir_all(&tmp_dir);
        Ok(())
    }
}
