//! Honest coverage, confidence, and limitation types inspired by REA.
//!
//! Empty output never implies a negative finding: every report distinguishes
//! between `Complete`, `Partial`, `Unknown`, and `Unavailable` coverage and
//! records explicit limitations whenever a limit, unsupported feature, or
//! missing external tool narrowed the inspection.

use serde::{Deserialize, Serialize};

/// Basis points confidence in `[0, 10_000]` (10_000 = 100.00%).
///
/// Using an integer newtype avoids floating-point arithmetic (`clippy::float_arithmetic`)
/// and keeps confidence ordering exact and verifiable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct ConfidenceBps(u16);

impl ConfidenceBps {
    /// Minimum possible confidence (0.00%).
    pub const ZERO: Self = Self(0);
    /// Maximum possible confidence (100.00%).
    pub const CERTAIN: Self = Self(10_000);
    /// High confidence (95.00%).
    pub const HIGH: Self = Self(9_500);
    /// Strong confidence (90.00%).
    pub const STRONG: Self = Self(9_000);
    /// Medium confidence (75.00%).
    pub const MEDIUM: Self = Self(7_500);
    /// Low heuristic confidence (50.00%).
    pub const LOW: Self = Self(5_000);

    /// Constructs a clamped confidence value in `[0, 10_000]`.
    #[must_use]
    pub const fn new_clamped(bps: u16) -> Self {
        if bps > 10_000 {
            Self(10_000)
        } else {
            Self(bps)
        }
    }

    /// Returns the raw basis-point integer (`0..=10_000`).
    #[must_use]
    pub const fn raw(self) -> u16 {
        self.0
    }
}

/// How much of the target surface an analysis actually observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Coverage {
    /// All relevant bytes/entries within the stated scope were inspected.
    Complete,
    /// Inspection succeeded partially (truncated, budget-capped, or some entries failed).
    Partial,
    /// Target could not be reliably classified or coverage cannot be determined.
    Unknown,
    /// Required parser or external tool was unavailable; nothing was inferred.
    Unavailable,
}

/// Structured reason explaining why an analysis is partial, unknown, or unavailable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limitation {
    /// Machine-readable limitation code (e.g. `truncated_sample`, `encrypted_fairplay`).
    pub code: String,
    /// Human-readable explanation of what was omitted or unobserved.
    pub message: String,
    /// Optional suggested next step for a human or coding agent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery: Option<String>,
}

impl Limitation {
    /// Creates a limitation record without a recovery hint.
    #[must_use]
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recovery: None,
        }
    }

    /// Creates a limitation record with an explicit recovery suggestion.
    #[must_use]
    pub fn with_recovery(
        code: impl Into<String>,
        message: impl Into<String>,
        recovery: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recovery: Some(recovery.into()),
        }
    }
}

/// Severity for static findings (e.g. unsafe pickle opcodes, disabled hardening).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FindingSeverity {
    /// Informational metadata.
    Info,
    /// Notable weakness or non-default configuration.
    Warning,
    /// High-risk pattern (e.g. executable pickle global, zip-bomb ratio, path escape).
    High,
}

/// A single structured static finding backed by explicit location/evidence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Finding {
    /// Severity level.
    pub severity: FindingSeverity,
    /// Stable finding identifier.
    pub code: String,
    /// Plain-English summary of what was observed.
    pub summary: String,
    /// Optional byte offset, entry path, or symbol location.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
}

impl Finding {
    /// Creates a structured finding.
    #[must_use]
    pub fn new(
        severity: FindingSeverity,
        code: impl Into<String>,
        summary: impl Into<String>,
        location: Option<String>,
    ) -> Self {
        Self {
            severity,
            code: code.into(),
            summary: summary.into(),
            location,
        }
    }
}

const _: () = assert!(ConfidenceBps::CERTAIN.raw() == 10_000);
const _: () = assert!(ConfidenceBps::HIGH.raw() > ConfidenceBps::MEDIUM.raw());
