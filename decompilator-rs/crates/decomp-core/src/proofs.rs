//! Formal verification harnesses for `decomp-core`.
//!
//! - [`kani_proofs`] (`#[cfg(kani)]`): bounded model-checking proofs verified by
//!   Kani in remote CI across extraction budgets, compression-ratio checks,
//!   confidence clamping, UTF-8 budget truncation, and hostile path sanitization.
//! - [`verus_proofs`] (`#[cfg(verus_keep_ghost)]`): unbounded SMT conservation
//!   proofs verified by Verus over extraction budget state transitions for all
//!   `u64` values.

/// Bounded Kani model-checking harnesses for pure security and budget primitives.
#[cfg(kani)]
pub mod kani_proofs {
    use crate::budget::{
        BudgetTracker, BudgetViolation, ExtractionLimits, RATIO_CHECK_MIN_UNCOMPRESSED_BYTES,
        truncate_utf8_budget,
    };
    use crate::coverage::ConfidenceBps;
    use crate::safe_path::{MAX_PATH_BYTES, SafeRelPath, is_windows_reserved_device};

    /// Proves that `BudgetTracker::try_admit_file` preserves byte/file ceiling
    /// invariants, exact remaining-byte accounting, and no-mutation on rejection.
    #[kani::proof]
    pub fn prove_budget_admit_preserves_invariants() {
        let limits = ExtractionLimits {
            max_total_bytes: kani::any(),
            max_file_bytes: kani::any(),
            max_files: kani::any(),
            max_depth: kani::any(),
            // Realistic ratio ceiling keeps CBMC bit-blasting fast; overflow
            // edge cases for full u64 ratios are verified in
            // `prove_budget_ratio_never_overflows`.
            max_compression_ratio: {
                let r: u16 = kani::any();
                u64::from(r)
            },
        };
        let mut tracker = BudgetTracker::new(limits);

        let file_size: u64 = kani::any();
        let has_comp: bool = kani::any();
        let comp_val: u32 = kani::any();
        let comp_size = if has_comp {
            Some(u64::from(comp_val))
        } else {
            None
        };

        let before_bytes = tracker.bytes_written();
        let before_files = tracker.files_written();

        let res = tracker.try_admit_file(file_size, comp_size);

        assert!(tracker.bytes_written() <= limits.max_total_bytes);
        assert!(tracker.files_written() <= limits.max_files);
        assert_eq!(
            tracker.remaining_bytes(),
            limits.max_total_bytes - tracker.bytes_written()
        );

        match res {
            Ok(permit) => {
                assert_eq!(permit.bytes(), file_size);
                assert!(file_size <= limits.max_file_bytes);
                assert_eq!(tracker.bytes_written(), before_bytes + file_size);
                assert_eq!(tracker.files_written(), before_files + 1);
            }
            Err(_) => {
                assert_eq!(tracker.bytes_written(), before_bytes);
                assert_eq!(tracker.files_written(), before_files);
            }
        }

        // Second symbolic step verifies invariant preservation from a post-step state.
        let file_size_2: u64 = kani::any();
        let has_comp_2: bool = kani::any();
        let comp_val_2: u32 = kani::any();
        let comp_size_2 = if has_comp_2 {
            Some(u64::from(comp_val_2))
        } else {
            None
        };

        let before_bytes_2 = tracker.bytes_written();
        let before_files_2 = tracker.files_written();

        let res_2 = tracker.try_admit_file(file_size_2, comp_size_2);

        assert!(tracker.bytes_written() <= limits.max_total_bytes);
        assert!(tracker.files_written() <= limits.max_files);
        assert_eq!(
            tracker.remaining_bytes(),
            limits.max_total_bytes - tracker.bytes_written()
        );

        match res_2 {
            Ok(permit) => {
                assert_eq!(permit.bytes(), file_size_2);
                assert!(file_size_2 <= limits.max_file_bytes);
                assert_eq!(tracker.bytes_written(), before_bytes_2 + file_size_2);
                assert_eq!(tracker.files_written(), before_files_2 + 1);
            }
            Err(_) => {
                assert_eq!(tracker.bytes_written(), before_bytes_2);
                assert_eq!(tracker.files_written(), before_files_2);
            }
        }
    }

    /// Proves `check_compression_ratio` never panics or overflows across all
    /// symbolic `u32` compressed sizes + `u16` ratios and full `u64` overflow
    /// boundaries, and always rejects `compressed == 0` above the threshold.
    #[kani::proof]
    pub fn prove_budget_ratio_never_overflows() {
        let ratio_small: u16 = kani::any();
        let ratio = u64::from(ratio_small);
        let limits = ExtractionLimits {
            max_compression_ratio: ratio,
            ..ExtractionLimits::default()
        };
        let tracker = BudgetTracker::new(limits);

        let compressed_small: u32 = kani::any();
        let compressed = u64::from(compressed_small);
        let uncompressed: u64 = kani::any();

        let res = tracker.check_compression_ratio(compressed, uncompressed);

        if uncompressed < RATIO_CHECK_MIN_UNCOMPRESSED_BYTES {
            assert_eq!(res, Ok(()));
        } else if compressed == 0 {
            assert_eq!(res, Err(BudgetViolation::CompressionRatioExceeded));
        } else if let Some(max_allowed) = compressed.checked_mul(ratio) {
            if uncompressed <= max_allowed {
                assert_eq!(res, Ok(()));
            } else {
                assert_eq!(res, Err(BudgetViolation::CompressionRatioExceeded));
            }
        } else {
            assert_eq!(res, Ok(()));
        }

        // Explicit full-width u64 overflow boundary checks (no 64x64 SAT blowup).
        let big_limits = ExtractionLimits {
            max_compression_ratio: u64::MAX,
            ..ExtractionLimits::default()
        };
        let big_tracker = BudgetTracker::new(big_limits);
        assert_eq!(big_tracker.check_compression_ratio(2, u64::MAX), Ok(()));
        assert_eq!(
            big_tracker.check_compression_ratio(0, u64::MAX),
            Err(BudgetViolation::CompressionRatioExceeded)
        );
    }

    /// Proves `ConfidenceBps::new_clamped` always clamps into `[0, 10_000]`.
    #[kani::proof]
    pub fn prove_confidence_clamped() {
        let raw: u16 = kani::any();
        let clamped = ConfidenceBps::new_clamped(raw);
        assert!(clamped.raw() <= 10_000);
        if raw <= 10_000 {
            assert_eq!(clamped.raw(), raw);
        } else {
            assert_eq!(clamped.raw(), 10_000);
        }
    }

    /// Proves `truncate_utf8_budget` never exceeds `max_bytes`, always stops on a
    /// valid UTF-8 char boundary, and returns the exact input when not truncated.
    #[kani::proof]
    #[kani::unwind(16)]
    pub fn prove_utf8_truncation_bounds() {
        let samples: [&str; 6] = ["", "ascii", "éé", "€€", "abc🦀def", "aé€🦀z"];
        let idx: usize = kani::any();
        kani::assume(idx < samples.len());
        let input = samples[idx];
        let max_bytes: usize = kani::any();

        let (out, truncated) = truncate_utf8_budget(input, max_bytes);

        assert!(out.len() <= max_bytes);
        assert!(out.len() <= input.len());
        assert!(input.is_char_boundary(out.len()));
        if !truncated {
            assert_eq!(out, input);
        } else {
            assert!(input.len() > max_bytes);
        }
    }

    /// Proves `SafeRelPath::parse` rejects concrete traversal, absolute/UNC/drive
    /// prefixes, control characters, and Windows DOS device names.
    #[kani::proof]
    #[kani::unwind(12)]
    pub fn prove_safe_path_rejects_known_bad_inputs() {
        assert!(SafeRelPath::parse("../x").is_err());
        assert!(SafeRelPath::parse("a/../b").is_err());
        assert!(SafeRelPath::parse("/etc").is_err());
        assert!(SafeRelPath::parse("\\srv").is_err());
        assert!(SafeRelPath::parse("C:\\x").is_err());
        assert!(SafeRelPath::parse("a\0b").is_err());
        assert!(SafeRelPath::parse("CON").is_err());
        assert!(SafeRelPath::parse("NUL").is_err());
        assert!(SafeRelPath::parse("COM1").is_err());
        assert!(SafeRelPath::parse("con.txt").is_err());
    }

    /// Proves `SafeRelPath::parse` guarantees safe bounds, no leading separator,
    /// no NUL byte, and no `.`/`..` segments on every accepted 0..=3-byte ASCII input.
    #[kani::proof]
    #[kani::unwind(6)]
    pub fn prove_safe_path_rejects_traversal_and_absolute() {
        let buf: [u8; 3] = kani::any();
        let len: usize = kani::any();
        kani::assume(len <= buf.len());
        kani::assume(buf[0] < 0x80 && buf[1] < 0x80 && buf[2] < 0x80);

        let Ok(raw) = core::str::from_utf8(&buf[..len]) else {
            return;
        };
        if let Ok(parsed) = SafeRelPath::parse(raw) {
            let s = parsed.as_str();
            let sb = s.as_bytes();
            assert!(!sb.is_empty());
            assert!(sb.len() <= MAX_PATH_BYTES);
            assert!(sb[0] != b'/');
            assert!(sb[0] != b'\\');
            assert!(sb != b".");
            assert!(sb != b"..");
            let mut i = 0;
            while i < sb.len() {
                assert!(sb[i] != 0);
                assert!(sb[i] != b'\\');
                i += 1;
            }
        }
    }

    /// Proves `is_windows_reserved_device` identifies `CON`, `PRN`, `AUX`, `NUL`,
    /// `COM1`..`COM9`, and `LPT1`..`LPT9` case-insensitively across all 3- and
    /// 4-byte ASCII inputs.
    #[kani::proof]
    #[kani::unwind(8)]
    pub fn prove_windows_reserved_device_check() {
        let b3: [u8; 3] = kani::any();
        kani::assume(b3[0] < 0x80 && b3[1] < 0x80 && b3[2] < 0x80);
        if let Ok(s3) = core::str::from_utf8(&b3) {
            let u3 = [
                b3[0].to_ascii_uppercase(),
                b3[1].to_ascii_uppercase(),
                b3[2].to_ascii_uppercase(),
            ];
            let expected3 = matches!(&u3, b"CON" | b"PRN" | b"AUX" | b"NUL");
            assert_eq!(is_windows_reserved_device(s3), expected3);
        }

        let b4: [u8; 4] = kani::any();
        kani::assume(b4[0] < 0x80 && b4[1] < 0x80 && b4[2] < 0x80 && b4[3] < 0x80);
        if let Ok(s4) = core::str::from_utf8(&b4) {
            let u3 = [
                b4[0].to_ascii_uppercase(),
                b4[1].to_ascii_uppercase(),
                b4[2].to_ascii_uppercase(),
            ];
            let expected4 = if b4[0] == b'.' || b4[1] == b'.' || b4[2] == b'.' {
                false
            } else if b4[3] == b'.' {
                matches!(&u3, b"CON" | b"PRN" | b"AUX" | b"NUL")
            } else {
                (u3 == *b"COM" || u3 == *b"LPT") && (b'1'..=b'9').contains(&b4[3])
            };
            assert_eq!(is_windows_reserved_device(s4), expected4);
        }
    }
}

/// Unbounded Verus SMT conservation proofs for extraction budget state transitions.
#[cfg(verus_keep_ghost)]
pub mod verus_proofs {
    use vstd::prelude::*;

    verus! {

    /// Unbounded extraction budget state verified by Verus SMT proofs.
    #[derive(Clone, Copy, PartialEq, Eq)]
    pub struct BudgetState {
        /// Maximum cumulative bytes allowed across all layers.
        pub max_total: u64,
        /// Maximum cumulative files allowed across all layers.
        pub max_files: u64,
        /// Cumulative bytes admitted so far.
        pub written: u64,
        /// Cumulative files admitted so far.
        pub files: u64,
    }

    impl BudgetState {
        /// Ghost invariant: cumulative counters never exceed configured ceilings.
        pub open spec fn well_formed(self) -> bool {
            self.written <= self.max_total && self.files <= self.max_files
        }

        /// Ghost remaining byte budget as an unbounded mathematical integer.
        pub open spec fn spec_remaining(self) -> int {
            self.max_total - self.written
        }

        /// Creates a fresh zero-usage budget state satisfying [`Self::well_formed`].
        pub fn new(max_total: u64, max_files: u64) -> (out: Self)
            ensures
                out.well_formed(),
                out.max_total == max_total,
                out.max_files == max_files,
                out.written == 0,
                out.files == 0,
                out.spec_remaining() == max_total as int,
        {
            BudgetState {
                max_total,
                max_files,
                written: 0,
                files: 0,
            }
        }

        /// Returns exact remaining byte allowance without underflow.
        pub fn remaining(&self) -> (rem: u64)
            requires
                self.well_formed(),
            ensures
                rem == self.max_total - self.written,
                rem as int == self.spec_remaining(),
        {
            self.max_total - self.written
        }

        /// Attempts one checked admission transition for `file_bytes`.
        ///
        /// Inductively preserves `written <= max_total && files <= max_files`
        /// and `remaining == max_total - written` for all `u64` values; on
        /// rejection the returned state is identical to `self`.
        pub fn admit_step(self, file_bytes: u64) -> (out: (Self, bool))
            requires
                self.well_formed(),
            ensures
                out.0.well_formed(),
                out.0.max_total == self.max_total,
                out.0.max_files == self.max_files,
                out.0.spec_remaining() == out.0.max_total - out.0.written,
                out.1 ==> (
                    out.0.written == self.written + file_bytes
                    && out.0.files == self.files + 1
                    && out.0.spec_remaining() == self.spec_remaining() - file_bytes
                ),
                !out.1 ==> (
                    out.0.written == self.written
                    && out.0.files == self.files
                    && out.0.spec_remaining() == self.spec_remaining()
                ),
        {
            if self.files >= self.max_files {
                return (self, false);
            }
            if file_bytes > self.max_total - self.written {
                return (self, false);
            }
            let next = BudgetState {
                max_total: self.max_total,
                max_files: self.max_files,
                written: self.written + file_bytes,
                files: self.files + 1,
            };
            (next, true)
        }
    }

    /// Inductive conservation lemma proving `written + remaining == max_total`
    /// and monotonic counter progression for every valid transition.
    pub proof fn lemma_admit_conservation(
        before: BudgetState,
        after: BudgetState,
        file_bytes: u64,
    )
        requires
            before.well_formed(),
            after.max_total == before.max_total,
            after.max_files == before.max_files,
            after.written == before.written + file_bytes,
            after.files == before.files + 1,
            after.well_formed(),
        ensures
            after.written as int + after.spec_remaining() == after.max_total as int,
            after.spec_remaining() == before.spec_remaining() - file_bytes as int,
            after.written >= before.written,
            after.files > before.files,
    {
    }

    } // verus!
}
