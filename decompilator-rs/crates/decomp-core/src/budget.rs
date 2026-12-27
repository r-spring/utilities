//! Checked extraction, layer-depth, compression-ratio, and agent-output budgets.
//!
//! Designed for formal verification: every counter transition uses checked
//! integer arithmetic with zero floating-point operations and preserves
//! `bytes_written <= max_total_bytes`, `files_written <= max_files`, and
//! `depth <= max_depth` monotonically.

use serde::{Deserialize, Serialize};

/// Default maximum total extracted bytes across all layers (512 MiB).
pub const DEFAULT_MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
/// Default maximum single extracted file size (128 MiB).
pub const DEFAULT_MAX_FILE_BYTES: u64 = 128 * 1024 * 1024;
/// Default maximum number of extracted files across all layers.
pub const DEFAULT_MAX_FILES: u64 = 20_000;
/// Default maximum recursive layer depth (`Decompile Deeply`).
pub const DEFAULT_MAX_DEPTH: u8 = 8;
/// Default maximum compression ratio (uncompressed / compressed) before zip-bomb refusal.
pub const DEFAULT_MAX_COMPRESSION_RATIO: u64 = 100;
/// Minimum uncompressed size before compression-ratio checks apply (1 MiB), so tiny
/// legitimately high-ratio text entries do not false-positive.
pub const RATIO_CHECK_MIN_UNCOMPRESSED_BYTES: u64 = 1024 * 1024;
/// Default inline JSON/Markdown budget for agent CLI output (32 KiB, matching REA).
pub const DEFAULT_AGENT_OUTPUT_BYTES: usize = 32 * 1024;

/// Policy limits for safe extraction and recursive layer unpacking.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtractionLimits {
    /// Maximum cumulative bytes written across all files and layers.
    pub max_total_bytes: u64,
    /// Maximum bytes allowed for any single extracted file.
    pub max_file_bytes: u64,
    /// Maximum cumulative file count across all layers.
    pub max_files: u64,
    /// Maximum recursive unpacking depth.
    pub max_depth: u8,
    /// Maximum allowed ratio `uncompressed / compressed` above `RATIO_CHECK_MIN_UNCOMPRESSED_BYTES`.
    pub max_compression_ratio: u64,
}

impl Default for ExtractionLimits {
    fn default() -> Self {
        Self {
            max_total_bytes: DEFAULT_MAX_TOTAL_BYTES,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_files: DEFAULT_MAX_FILES,
            max_depth: DEFAULT_MAX_DEPTH,
            max_compression_ratio: DEFAULT_MAX_COMPRESSION_RATIO,
        }
    }
}

/// Specific safety ceiling reached while unpacking or recursing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BudgetViolation {
    /// Single file exceeds `max_file_bytes`.
    FileTooLarge,
    /// Cumulative bytes would exceed `max_total_bytes` or overflow `u64`.
    TotalBytesExceeded,
    /// Cumulative file count would exceed `max_files` or overflow `u64`.
    MaxFilesExceeded,
    /// Requested recursion depth exceeds `max_depth`.
    MaxDepthExceeded,
    /// Compression ratio exceeds `max_compression_ratio` (zip-bomb protection).
    CompressionRatioExceeded,
}

/// Proof-carrying capability token proving a single file write was admitted by a [`BudgetTracker`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub struct WritePermit {
    bytes: u64,
}

impl WritePermit {
    /// Returns the admitted byte count.
    #[must_use]
    pub const fn bytes(self) -> u64 {
        self.bytes
    }
}

/// Monotonic, checked extraction budget state machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BudgetTracker {
    limits: ExtractionLimits,
    bytes_written: u64,
    files_written: u64,
}

impl BudgetTracker {
    /// Creates a new tracker at zero usage for the given limits.
    #[must_use]
    pub const fn new(limits: ExtractionLimits) -> Self {
        Self {
            limits,
            bytes_written: 0,
            files_written: 0,
        }
    }

    /// Returns the configured limits.
    #[must_use]
    pub const fn limits(&self) -> ExtractionLimits {
        self.limits
    }

    /// Returns cumulative admitted bytes.
    #[must_use]
    pub const fn bytes_written(&self) -> u64 {
        self.bytes_written
    }

    /// Returns cumulative admitted files.
    #[must_use]
    pub const fn files_written(&self) -> u64 {
        self.files_written
    }

    /// Returns remaining byte allowance (`limits.max_total_bytes - bytes_written`).
    #[must_use]
    pub const fn remaining_bytes(&self) -> u64 {
        self.limits
            .max_total_bytes
            .saturating_sub(self.bytes_written)
    }

    /// Checks whether entering `depth` is permitted by `limits.max_depth`.
    #[must_use]
    pub const fn check_depth(&self, depth: u8) -> Result<(), BudgetViolation> {
        if depth > self.limits.max_depth {
            Err(BudgetViolation::MaxDepthExceeded)
        } else {
            Ok(())
        }
    }

    /// Pure zip-bomb ratio check using checked integer multiplication (`uncompressed <= compressed * ratio`).
    #[must_use]
    pub const fn check_compression_ratio(
        &self,
        compressed_bytes: u64,
        uncompressed_bytes: u64,
    ) -> Result<(), BudgetViolation> {
        if uncompressed_bytes < RATIO_CHECK_MIN_UNCOMPRESSED_BYTES {
            return Ok(());
        }
        if compressed_bytes == 0 {
            return Err(BudgetViolation::CompressionRatioExceeded);
        }
        match compressed_bytes.checked_mul(self.limits.max_compression_ratio) {
            Some(max_allowed) if uncompressed_bytes <= max_allowed => Ok(()),
            Some(_) => Err(BudgetViolation::CompressionRatioExceeded),
            // If compressed * ratio overflows u64, any u64 uncompressed_bytes is <= that mathematical product.
            None => Ok(()),
        }
    }

    /// Attempts to admit one file of `uncompressed_bytes` (with optional `compressed_bytes`).
    ///
    /// On error, the tracker state is completely unchanged.
    #[must_use]
    pub fn try_admit_file(
        &mut self,
        uncompressed_bytes: u64,
        compressed_bytes: Option<u64>,
    ) -> Result<WritePermit, BudgetViolation> {
        if uncompressed_bytes > self.limits.max_file_bytes {
            return Err(BudgetViolation::FileTooLarge);
        }
        if let Some(comp) = compressed_bytes {
            self.check_compression_ratio(comp, uncompressed_bytes)?;
        }
        let next_files = self
            .files_written
            .checked_add(1)
            .ok_or(BudgetViolation::MaxFilesExceeded)?;
        if next_files > self.limits.max_files {
            return Err(BudgetViolation::MaxFilesExceeded);
        }
        let next_bytes = self
            .bytes_written
            .checked_add(uncompressed_bytes)
            .ok_or(BudgetViolation::TotalBytesExceeded)?;
        if next_bytes > self.limits.max_total_bytes {
            return Err(BudgetViolation::TotalBytesExceeded);
        }
        self.files_written = next_files;
        self.bytes_written = next_bytes;
        Ok(WritePermit {
            bytes: uncompressed_bytes,
        })
    }
}

/// Truncates UTF-8 text cleanly at a char boundary so agent output never blows context budgets.
///
/// Returns `(prefix, was_truncated)`.
#[must_use]
pub fn truncate_utf8_budget(input: &str, max_bytes: usize) -> (&str, bool) {
    if input.len() <= max_bytes {
        return (input, false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (&input[..end], true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admits_within_limits_and_preserves_state_on_rejection() {
        let limits = ExtractionLimits {
            max_total_bytes: 1_000,
            max_file_bytes: 600,
            max_files: 2,
            max_depth: 3,
            max_compression_ratio: 10,
        };
        let mut tracker = BudgetTracker::new(limits);

        assert_eq!(
            tracker.try_admit_file(500, None).map(WritePermit::bytes),
            Ok(500)
        );
        assert_eq!(tracker.bytes_written(), 500);
        assert_eq!(tracker.files_written(), 1);

        // Single-file cap rejects without mutating counters.
        assert_eq!(
            tracker.try_admit_file(601, None),
            Err(BudgetViolation::FileTooLarge)
        );
        assert_eq!(tracker.bytes_written(), 500);
        assert_eq!(tracker.files_written(), 1);

        // Total-bytes cap rejects without mutating counters.
        assert_eq!(
            tracker.try_admit_file(501, None),
            Err(BudgetViolation::TotalBytesExceeded)
        );
        assert_eq!(tracker.bytes_written(), 500);

        // Second valid file succeeds; third hits max_files.
        assert_eq!(
            tracker.try_admit_file(500, None).map(WritePermit::bytes),
            Ok(500)
        );
        assert_eq!(
            tracker.try_admit_file(0, None),
            Err(BudgetViolation::MaxFilesExceeded)
        );
        assert_eq!(tracker.remaining_bytes(), 0);
    }

    #[test]
    fn zip_bomb_ratio_detected_above_threshold() {
        let tracker = BudgetTracker::new(ExtractionLimits::default());
        // Tiny high-ratio file under 1 MiB threshold is allowed.
        assert_eq!(tracker.check_compression_ratio(10, 500_000), Ok(()));
        // 200 MiB from 100 KiB => ratio 2048 > 100 => rejected.
        assert_eq!(
            tracker.check_compression_ratio(100_000, 200 * 1024 * 1024),
            Err(BudgetViolation::CompressionRatioExceeded)
        );
        // Zero compressed bytes for large output => rejected.
        assert_eq!(
            tracker.check_compression_ratio(0, 2 * 1024 * 1024),
            Err(BudgetViolation::CompressionRatioExceeded)
        );
    }

    #[test]
    fn utf8_truncation_respects_multibyte_boundaries() {
        let s = "abc🦀def";
        // "abc" is 3 bytes, crab is 4 bytes (bytes 3..7).
        let (out, truncated) = truncate_utf8_budget(s, 5);
        assert!(truncated);
        assert_eq!(out, "abc");
    }
}
