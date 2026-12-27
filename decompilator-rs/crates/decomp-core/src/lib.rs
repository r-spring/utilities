//! Pure, zero-I/O, formally verified core for Decompilator-RS.
//!
//! Every module in this crate operates strictly on in-memory byte slices and
//! strings, performs no filesystem, network, or process I/O, forbids `unsafe`,
//! and avoids floating-point arithmetic so bounded Kani proofs and selective
//! Verus invariants cover the untrusted-input parsing boundary directly.

#![forbid(unsafe_code)]

pub mod budget;
pub mod coverage;
pub mod detect;
pub mod diff;
pub mod formats;
pub mod js_graph;
pub mod model_scan;
pub mod native_meta;
pub mod safe_path;

#[cfg(any(kani, verus_keep_ghost))]
pub mod proofs;

/// Current semantic schema version emitted by CLI JSON reports.
pub const REPORT_SCHEMA_VERSION: u32 = 1;

const _: () = assert!(REPORT_SCHEMA_VERSION >= 1);
const _: () = assert!(budget::DEFAULT_MAX_TOTAL_BYTES > budget::DEFAULT_MAX_FILE_BYTES);
const _: () = assert!(budget::DEFAULT_MAX_DEPTH >= 1 && budget::DEFAULT_MAX_DEPTH <= 32);
const _: () = assert!(safe_path::MAX_PATH_BYTES <= 4096);
