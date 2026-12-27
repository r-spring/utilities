//! Content-addressed SHA-256 cache layout and compact `INDEX.md` generator.
//!
//! Uses streaming 64 KiB reads for hashing large artifacts and writes a single
//! scannable `INDEX.md` inside each cache entry directory so coding agents can
//! orient themselves in one file read instead of many exploratory calls.

use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use decomp_core::coverage::{Coverage, FindingSeverity};
use decomp_core::detect::DetectionReport;
use sha2::{Digest, Sha256};

/// Streaming chunk size for SHA-256 file hashing (64 KiB).
const HASH_BUFFER_BYTES: usize = 64 * 1024;

/// Formats arbitrary bytes as a lowercase hexadecimal string without extra crates.
#[must_use]
pub fn bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &b in bytes {
        out.push(char::from(HEX[usize::from(b >> 4)]));
        out.push(char::from(HEX[usize::from(b & 0x0f)]));
    }
    out
}

/// Computes the lowercase hexadecimal SHA-256 digest of an in-memory byte slice.
#[must_use]
pub fn sha256_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    bytes_to_hex(digest.as_slice())
}

/// Streams a file in 64 KiB chunks and returns its lowercase hexadecimal SHA-256 digest.
pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path)
        .map_err(|e| format!("failed to open {} for SHA-256 hashing: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0_u8; HASH_BUFFER_BYTES];
    loop {
        let n = file.read(&mut buf).map_err(|e| {
            format!(
                "failed reading {} during SHA-256 hashing: {e}",
                path.display()
            )
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(bytes_to_hex(digest.as_slice()))
}

/// Content-addressed root directory storing extracted target artifacts keyed by SHA-256.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheRoot {
    root: PathBuf,
}

impl CacheRoot {
    /// Creates a new [`CacheRoot`] backed by `root`.
    #[must_use]
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    /// Returns the base directory path of this cache root.
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Returns the deterministic directory path for a given SHA-256 hex digest.
    ///
    /// Non-alphanumeric characters are stripped so malformed digests cannot
    /// traverse outside the cache root.
    #[must_use]
    pub fn entry_dir(&self, sha256: &str) -> PathBuf {
        let sanitized: String = sha256
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .take(64)
            .collect();
        let leaf = if sanitized.is_empty() {
            "invalid-digest".to_string()
        } else {
            sanitized.to_ascii_lowercase()
        };
        self.root.join(leaf)
    }

    /// Creates (if absent) and returns the cache entry directory for `sha256`.
    pub fn ensure_entry_dir(&self, sha256: &str) -> Result<PathBuf, String> {
        let dir = self.entry_dir(sha256);
        fs::create_dir_all(&dir)
            .map_err(|e| format!("failed to create cache directory {}: {e}", dir.display()))?;
        Ok(dir)
    }
}

/// Writes a concise, scannable `INDEX.md` inside `dir` summarizing format detection,
/// extraction counts, findings, limitations, and entry pointers.
pub fn write_index_markdown(
    dir: &Path,
    report: &DetectionReport,
    files_extracted: u64,
    bytes_extracted: u64,
    layers_opened: usize,
    has_arch_md: bool,
) -> Result<PathBuf, String> {
    let primary_label = report
        .matches
        .first()
        .map_or("unknown", |m| m.label.as_str());
    let coverage_str = coverage_label(report.coverage);

    let mut md = String::with_capacity(2048);
    let _ = writeln!(md, "# Decompilator-RS Target Index");
    let _ = writeln!(md);
    let _ = writeln!(md, "- Target: `{}` ({} bytes)", report.name, report.size);
    let _ = writeln!(md, "- Primary format: `{primary_label}`");
    let _ = writeln!(md, "- Coverage: `{coverage_str}`");
    let _ = writeln!(md, "- Files extracted: {files_extracted}");
    let _ = writeln!(md, "- Bytes extracted: {bytes_extracted}");
    let _ = writeln!(md, "- Layers opened: {layers_opened}");

    let _ = writeln!(md);
    let _ = writeln!(md, "## Entry Points");
    let _ = writeln!(md);
    let _ = writeln!(
        md,
        "- [report.json](report.json) — full structured detection report"
    );
    if files_extracted > 0 {
        let _ = writeln!(md, "- `unpacked/` — safely extracted artifact tree");
    }
    if has_arch_md {
        let _ = writeln!(
            md,
            "- [ARCHITECTURE.md](ARCHITECTURE.md) — static JavaScript/Electron semantic graph"
        );
        let _ = writeln!(
            md,
            "- [architecture.json](architecture.json) — machine-readable JS/Electron graph"
        );
    }

    if !report.matches.is_empty() {
        let _ = writeln!(md);
        let _ = writeln!(md, "## Detection Evidence");
        let _ = writeln!(md);
        for m in report.matches.iter().take(16) {
            let evidence = if m.evidence.is_empty() {
                "no additional evidence".to_string()
            } else {
                m.evidence.join("; ")
            };
            let _ = writeln!(
                md,
                "- `{:?}` — {} ({} bps): {}",
                m.id,
                m.label,
                m.confidence.raw(),
                evidence
            );
        }
    }

    if !report.findings.is_empty() {
        let _ = writeln!(md);
        let _ = writeln!(md, "## Findings");
        let _ = writeln!(md);
        for f in report.findings.iter().take(32) {
            let sev = severity_label(f.severity);
            match f.location.as_deref() {
                Some(where_at) => {
                    let _ = writeln!(md, "- [{sev}] `{}` ({where_at}): {}", f.code, f.summary);
                }
                None => {
                    let _ = writeln!(md, "- [{sev}] `{}`: {}", f.code, f.summary);
                }
            }
        }
    }

    if !report.limitations.is_empty() {
        let _ = writeln!(md);
        let _ = writeln!(md, "## Limitations");
        let _ = writeln!(md);
        for lim in report.limitations.iter().take(32) {
            let _ = writeln!(md, "- `{}`: {}", lim.code, lim.message);
        }
    }

    let index_path = dir.join("INDEX.md");
    fs::write(&index_path, md.as_bytes())
        .map_err(|e| format!("failed to write {}: {e}", index_path.display()))?;
    Ok(index_path)
}

const fn coverage_label(coverage: Coverage) -> &'static str {
    match coverage {
        Coverage::Complete => "complete",
        Coverage::Partial => "partial",
        Coverage::Unknown => "unknown",
        Coverage::Unavailable => "unavailable",
    }
}

const fn severity_label(severity: FindingSeverity) -> &'static str {
    match severity {
        FindingSeverity::Info => "info",
        FindingSeverity::Warning => "warning",
        FindingSeverity::High => "high",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_nist_abc_vector() {
        assert_eq!(
            sha256_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn cache_root_sanitizes_malformed_digests() {
        let root = CacheRoot::new(PathBuf::from("cache-root"));
        let entry = root.entry_dir("../../etc/passwd");
        assert_eq!(entry, PathBuf::from("cache-root").join("etcpasswd"));
    }

    #[test]
    fn sha256_file_matches_in_memory_digest() -> Result<(), String> {
        let tmp_dir =
            std::env::temp_dir().join(format!("decomp-io-cache-test-{}", std::process::id()));
        fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
        let sample = tmp_dir.join("sample.bin");
        fs::write(&sample, b"hello decompilator-rs").map_err(|e| e.to_string())?;
        let file_hash = sha256_file(&sample)?;
        let mem_hash = sha256_bytes(b"hello decompilator-rs");
        let _ = fs::remove_dir_all(&tmp_dir);
        assert_eq!(file_hash, mem_hash);
        Ok(())
    }
}
