//! Imperative I/O shell for Decompilator-RS.
//!
//! All filesystem access, archive extraction, external tool discovery, and
//! persistent Ghidra subprocess orchestration live in this crate. Every
//! untrusted path and write size is gated by the pure `decomp-core` types
//! (`SafeRelPath`, `BudgetTracker`, `WritePermit`) before touching disk.

#![forbid(unsafe_code)]

pub mod cache;
pub mod ghidra;
pub mod pipeline;
pub mod runners;
pub mod tools;
pub mod unpack;
