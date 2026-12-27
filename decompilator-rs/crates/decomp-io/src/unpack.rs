//! Budget-enforced, path-sanitized archive unpackers.
//!
//! Every extracted entry is validated through [`SafeRelPath::parse`] and admitted
//! through [`BudgetTracker::try_admit_file`] before any directory or file is
//! written to disk. ZIP extraction additionally caps reads with
//! `std::io::Read::take(permit.bytes())` so lying archive headers cannot
//! over-write past their admitted byte budget.

use std::fs::{self, File};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};

use decomp_core::budget::{BudgetTracker, BudgetViolation};
use decomp_core::coverage::Limitation;
use decomp_core::formats::{parse_asar_header, parse_crx_header, parse_godot_pck};
use decomp_core::safe_path::{PathError, SafeRelPath};
use serde::{Deserialize, Serialize};
use zip::ZipArchive;

/// Copy buffer size for bounded streaming extraction (64 KiB).
const COPY_BUF_BYTES: usize = 64 * 1024;

/// Summary of a single archive unpacking operation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnpackSummary {
    /// Number of regular files successfully written to disk.
    pub files_extracted: u64,
    /// Total bytes written across all extracted files.
    pub bytes_extracted: u64,
    /// Absolute or output-rooted paths of extracted files.
    pub extracted_paths: Vec<PathBuf>,
    /// Honest record of any skipped, truncated, or unsafe entries encountered.
    pub limitations: Vec<Limitation>,
}

/// Safely extracts a ZIP (or APK/JAR/VSIX/DOCX/XPI) archive from an in-memory byte slice.
///
/// Validates every entry path via [`SafeRelPath::parse`], skips Unix symlinks,
/// enforces compression-ratio and byte/file ceilings via [`BudgetTracker`], and
/// bounds each decompressed stream to `permit.bytes()`.
pub fn unpack_zip_slice(
    bytes: &[u8],
    out_dir: &Path,
    tracker: &mut BudgetTracker,
) -> Result<UnpackSummary, String> {
    fs::create_dir_all(out_dir).map_err(|e| {
        format!(
            "failed to create output directory {}: {e}",
            out_dir.display()
        )
    })?;

    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("failed to open ZIP archive: {e}"))?;

    let mut summary = UnpackSummary::default();
    let entry_count = archive.len();

    for idx in 0..entry_count {
        let mut entry = match archive.by_index(idx) {
            Ok(e) => e,
            Err(e) => {
                summary.limitations.push(Limitation::new(
                    "zip_entry_unreadable",
                    format!("Skipped unreadable ZIP entry #{idx}: {e}"),
                ));
                continue;
            }
        };

        if entry.is_dir() {
            continue;
        }

        let raw_name = match entry.name() {
            Ok(name) => name.into_owned(),
            Err(e) => {
                summary.limitations.push(Limitation::new(
                    "zip_entry_name_invalid",
                    format!("Skipped ZIP entry #{idx} with invalid name: {e}"),
                ));
                continue;
            }
        };
        if let Some(mode) = entry.unix_mode()
            && (mode & 0o170_000) == 0o120_000
        {
            summary.limitations.push(Limitation::new(
                "skipped_symlink_entry",
                format!("Skipped symlink entry `{raw_name}` inside ZIP archive."),
            ));
            continue;
        }

        let safe_rel = match SafeRelPath::parse(&raw_name) {
            Ok(p) => p,
            Err(err) => {
                summary
                    .limitations
                    .push(path_error_limitation(&raw_name, err));
                continue;
            }
        };

        let claimed_size = entry.size();
        let compressed_size = entry.compressed_size();
        let permit = match tracker.try_admit_file(claimed_size, Some(compressed_size)) {
            Ok(p) => p,
            Err(violation) => {
                summary
                    .limitations
                    .push(budget_violation_limitation(&raw_name, violation));
                if matches!(
                    violation,
                    BudgetViolation::TotalBytesExceeded | BudgetViolation::MaxFilesExceeded
                ) {
                    break;
                }
                continue;
            }
        };

        let dest = resolve_safe_output_path(out_dir, &safe_rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create directory {}: {e}", parent.display()))?;
        }

        let mut out_file =
            File::create(&dest).map_err(|e| format!("failed to create {}: {e}", dest.display()))?;

        let mut bounded_reader = (&mut entry).take(permit.bytes());
        let written = copy_bounded(&mut bounded_reader, &mut out_file)
            .map_err(|e| format!("failed extracting `{raw_name}`: {e}"))?;

        // Detect lying ZIP headers that expand beyond their declared uncompressed size.
        let mut probe = [0_u8; 1];
        if let Ok(extra) = entry.read(&mut probe)
            && extra > 0
        {
            summary.limitations.push(Limitation::new(
                "zip_header_size_mismatch",
                format!(
                    "ZIP entry `{raw_name}` produced more bytes than its declared size ({}); truncated safely at permit boundary.",
                    permit.bytes()
                ),
            ));
        }

        summary.files_extracted = summary.files_extracted.saturating_add(1);
        summary.bytes_extracted = summary.bytes_extracted.saturating_add(written);
        summary.extracted_paths.push(dest);
    }

    Ok(summary)
}

/// Unpacks a Chrome/Chromium `.crx` extension by parsing its CRX2/CRX3 header and
/// delegating the embedded ZIP payload to [`unpack_zip_slice`].
pub fn unpack_crx_bytes(
    bytes: &[u8],
    out_dir: &Path,
    tracker: &mut BudgetTracker,
) -> Result<UnpackSummary, String> {
    let hdr = parse_crx_header(bytes).map_err(|e| format!("invalid CRX header: {e:?}"))?;
    if hdr.zip_offset > bytes.len() {
        return Err(format!(
            "CRX zip_offset ({}) exceeds input size ({})",
            hdr.zip_offset,
            bytes.len()
        ));
    }
    unpack_zip_slice(&bytes[hdr.zip_offset..], out_dir, tracker)
}

/// Safely unpacks an Electron `.asar` archive using checked slice bounds,
/// [`SafeRelPath::parse`], and [`BudgetTracker::try_admit_file`].
pub fn unpack_asar_bytes(
    bytes: &[u8],
    out_dir: &Path,
    tracker: &mut BudgetTracker,
) -> Result<UnpackSummary, String> {
    let hdr = parse_asar_header(bytes).map_err(|e| format!("invalid ASAR header: {e:?}"))?;
    fs::create_dir_all(out_dir).map_err(|e| {
        format!(
            "failed to create output directory {}: {e}",
            out_dir.display()
        )
    })?;

    let mut summary = UnpackSummary::default();
    let mut unpacked_external_count: u64 = 0;

    for entry in &hdr.entries {
        if entry.unpacked {
            unpacked_external_count = unpacked_external_count.saturating_add(1);
            continue;
        }

        let safe_rel = match SafeRelPath::parse(&entry.path) {
            Ok(p) => p,
            Err(err) => {
                summary
                    .limitations
                    .push(path_error_limitation(&entry.path, err));
                continue;
            }
        };

        let Some(raw_offset) = entry.offset else {
            summary.limitations.push(Limitation::new(
                "asar_missing_offset",
                format!(
                    "Skipped packed ASAR entry `{}` missing byte offset.",
                    entry.path
                ),
            ));
            continue;
        };

        let rel_offset = match usize::try_from(raw_offset) {
            Ok(v) => v,
            Err(_) => {
                summary.limitations.push(Limitation::new(
                    "asar_offset_overflow",
                    format!(
                        "Skipped ASAR entry `{}` with out-of-range offset.",
                        entry.path
                    ),
                ));
                continue;
            }
        };
        let entry_len = match usize::try_from(entry.size) {
            Ok(v) => v,
            Err(_) => {
                summary.limitations.push(Limitation::new(
                    "asar_size_overflow",
                    format!(
                        "Skipped ASAR entry `{}` with out-of-range size.",
                        entry.path
                    ),
                ));
                continue;
            }
        };

        let start = match hdr.data_offset.checked_add(rel_offset) {
            Some(s) => s,
            None => {
                summary.limitations.push(Limitation::new(
                    "asar_offset_overflow",
                    format!(
                        "Skipped ASAR entry `{}` due to offset overflow.",
                        entry.path
                    ),
                ));
                continue;
            }
        };
        let _end = match start.checked_add(entry_len) {
            Some(e) if e <= bytes.len() => e,
            _ => {
                summary.limitations.push(Limitation::new(
                    "asar_entry_out_of_bounds",
                    format!(
                        "Skipped ASAR entry `{}` extending past archive end (start={start}, size={entry_len}, total={}).",
                        entry.path,
                        bytes.len()
                    ),
                ));
                continue;
            }
        };

        let permit = match tracker.try_admit_file(entry.size, None) {
            Ok(p) => p,
            Err(violation) => {
                summary
                    .limitations
                    .push(budget_violation_limitation(&entry.path, violation));
                if matches!(
                    violation,
                    BudgetViolation::TotalBytesExceeded | BudgetViolation::MaxFilesExceeded
                ) {
                    break;
                }
                continue;
            }
        };

        let write_len = usize::try_from(permit.bytes())
            .unwrap_or(entry_len)
            .min(entry_len);
        let dest = resolve_safe_output_path(out_dir, &safe_rel);
        write_slice_to_file(&dest, &bytes[start..start + write_len])?;

        let written_u64 = u64::try_from(write_len).unwrap_or(entry.size);
        summary.files_extracted = summary.files_extracted.saturating_add(1);
        summary.bytes_extracted = summary.bytes_extracted.saturating_add(written_u64);
        summary.extracted_paths.push(dest);
    }

    if unpacked_external_count > 0 {
        summary.limitations.push(Limitation::new(
            "asar_unpacked_external_files",
            format!(
                "{unpacked_external_count} ASAR entries are flagged `unpacked` and reside externally in `*.asar.unpacked/`."
            ),
        ));
    }

    Ok(summary)
}

/// Safely unpacks a Godot `.pck` resource pack using checked slice bounds,
/// [`SafeRelPath::parse`], and [`BudgetTracker::try_admit_file`].
pub fn unpack_godot_pck_bytes(
    bytes: &[u8],
    out_dir: &Path,
    tracker: &mut BudgetTracker,
) -> Result<UnpackSummary, String> {
    let hdr = parse_godot_pck(bytes).map_err(|e| format!("invalid Godot PCK header: {e:?}"))?;
    fs::create_dir_all(out_dir).map_err(|e| {
        format!(
            "failed to create output directory {}: {e}",
            out_dir.display()
        )
    })?;

    let mut summary = UnpackSummary::default();

    for entry in &hdr.entries {
        let stripped = entry
            .path
            .strip_prefix("res://")
            .unwrap_or(&entry.path)
            .trim_start_matches('/');
        let safe_rel = match SafeRelPath::parse(stripped) {
            Ok(p) => p,
            Err(err) => {
                summary
                    .limitations
                    .push(path_error_limitation(&entry.path, err));
                continue;
            }
        };

        let start = match usize::try_from(entry.offset) {
            Ok(v) => v,
            Err(_) => {
                summary.limitations.push(Limitation::new(
                    "pck_offset_overflow",
                    format!(
                        "Skipped PCK entry `{}` with out-of-range offset.",
                        entry.path
                    ),
                ));
                continue;
            }
        };
        let entry_len = match usize::try_from(entry.size) {
            Ok(v) => v,
            Err(_) => {
                summary.limitations.push(Limitation::new(
                    "pck_size_overflow",
                    format!("Skipped PCK entry `{}` with out-of-range size.", entry.path),
                ));
                continue;
            }
        };
        let _end = match start.checked_add(entry_len) {
            Some(e) if e <= bytes.len() => e,
            _ => {
                summary.limitations.push(Limitation::new(
                    "pck_entry_out_of_bounds",
                    format!(
                        "Skipped PCK entry `{}` extending past pack end (start={start}, size={entry_len}, total={}).",
                        entry.path,
                        bytes.len()
                    ),
                ));
                continue;
            }
        };

        let permit = match tracker.try_admit_file(entry.size, None) {
            Ok(p) => p,
            Err(violation) => {
                summary
                    .limitations
                    .push(budget_violation_limitation(&entry.path, violation));
                if matches!(
                    violation,
                    BudgetViolation::TotalBytesExceeded | BudgetViolation::MaxFilesExceeded
                ) {
                    break;
                }
                continue;
            }
        };

        let write_len = usize::try_from(permit.bytes())
            .unwrap_or(entry_len)
            .min(entry_len);
        let dest = resolve_safe_output_path(out_dir, &safe_rel);
        write_slice_to_file(&dest, &bytes[start..start + write_len])?;

        let written_u64 = u64::try_from(write_len).unwrap_or(entry.size);
        summary.files_extracted = summary.files_extracted.saturating_add(1);
        summary.bytes_extracted = summary.bytes_extracted.saturating_add(written_u64);
        summary.extracted_paths.push(dest);
    }

    Ok(summary)
}

fn resolve_safe_output_path(out_dir: &Path, rel: &SafeRelPath) -> PathBuf {
    let mut dest = out_dir.to_path_buf();
    for seg in rel.segments() {
        dest.push(seg);
    }
    dest
}

fn write_slice_to_file(dest: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create directory {}: {e}", parent.display()))?;
    }
    fs::write(dest, data).map_err(|e| format!("failed to write {}: {e}", dest.display()))
}

fn copy_bounded<R: Read, W: Write>(reader: &mut R, writer: &mut W) -> std::io::Result<u64> {
    let mut buf = [0_u8; COPY_BUF_BYTES];
    let mut total: u64 = 0;
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n])?;
        let n_u64 = u64::try_from(n).unwrap_or(u64::MAX);
        total = total.saturating_add(n_u64);
    }
    Ok(total)
}

fn path_error_limitation(raw_path: &str, err: PathError) -> Limitation {
    Limitation::new(
        "rejected_unsafe_entry_path",
        format!("Rejected unsafe archive path `{raw_path}` ({err:?})."),
    )
}

fn budget_violation_limitation(raw_path: &str, violation: BudgetViolation) -> Limitation {
    Limitation::with_recovery(
        "extraction_budget_reached",
        format!("Stopped/skipped `{raw_path}` due to safety budget ({violation:?})."),
        "Raise ExtractionLimits explicitly if this archive is trusted.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use decomp_core::budget::ExtractionLimits;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn build_test_zip(entries: &[(&str, &[u8])]) -> Result<Vec<u8>, String> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (name, data) in entries {
                writer
                    .start_file(*name, opts)
                    .map_err(|e| format!("start_file failed: {e}"))?;
                writer
                    .write_all(data)
                    .map_err(|e| format!("write_all failed: {e}"))?;
            }
            writer
                .finish()
                .map_err(|e| format!("finish zip failed: {e}"))?;
        }
        Ok(cursor.into_inner())
    }

    #[test]
    fn zip_unpack_blocks_traversal_and_extracts_safe_entries() -> Result<(), String> {
        let bytes = build_test_zip(&[
            ("../escape.txt", b"evil"),
            ("src/hello.txt", b"safe-content"),
            ("dir/CON.txt", b"dos-device"),
        ])?;
        let out_dir =
            std::env::temp_dir().join(format!("decomp-io-unpack-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&out_dir);

        let mut tracker = BudgetTracker::new(ExtractionLimits::default());
        let summary = unpack_zip_slice(&bytes, &out_dir, &mut tracker)?;

        assert_eq!(summary.files_extracted, 1);
        assert_eq!(summary.bytes_extracted, 12);
        assert_eq!(summary.limitations.len(), 2);
        assert!(out_dir.join("src").join("hello.txt").is_file());

        let _ = fs::remove_dir_all(&out_dir);
        Ok(())
    }

    #[test]
    fn zip_unpack_enforces_total_byte_budget() -> Result<(), String> {
        let bytes = build_test_zip(&[("a.bin", b"0123456789"), ("b.bin", b"0123456789")])?;
        let out_dir = std::env::temp_dir().join(format!(
            "decomp-io-unpack-budget-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&out_dir);

        let limits = ExtractionLimits {
            max_total_bytes: 15,
            max_file_bytes: 15,
            max_files: 10,
            max_depth: 2,
            max_compression_ratio: 100,
        };
        let mut tracker = BudgetTracker::new(limits);
        let summary = unpack_zip_slice(&bytes, &out_dir, &mut tracker)?;

        assert_eq!(summary.files_extracted, 1);
        assert_eq!(summary.bytes_extracted, 10);
        assert!(!summary.limitations.is_empty());

        let _ = fs::remove_dir_all(&out_dir);
        Ok(())
    }
}
