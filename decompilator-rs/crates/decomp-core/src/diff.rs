//! Disciplined binary symbol matching and file-tree diffing engine.
//!
//! Follows REA's anti-guessing matching rules:
//! - Stage 1 pairs only unique exact `body_sha256` hashes (`MatchBasis::BodySha256`).
//!   Repeated identical hashes across binaries are recorded as `unresolved` rather
//!   than paired via Cartesian guessing.
//! - Stage 2 pairs remaining symbols by unique exact `name` (`MatchBasis::ExactName`),
//!   explicitly excluding generic disassembler placeholder names (`FUN_*`, `sub_*`).
//!   Duplicate names across binaries are likewise recorded as `unresolved`.
//! - Remaining symbols are partitioned into `only_left` and `only_right`, preserving
//!   exact symbol accounting and reporting honest [`Coverage`] and [`Limitation`] records.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::coverage::{Coverage, Limitation};

/// A single symbol extracted from a binary or decompiled unit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolEntry {
    /// Symbol name (or disassembler placeholder such as `FUN_00401000` / `sub_1000`).
    pub name: String,
    /// Hex or symbolic virtual address of the symbol.
    pub address: String,
    /// Symbol size in bytes.
    pub size: u64,
    /// Optional SHA-256 digest of the normalized symbol body.
    pub body_sha256: Option<String>,
}

/// Deterministic justification for why two symbols were paired.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchBasis {
    /// Unique exact match on normalized `body_sha256`.
    BodySha256,
    /// Unique exact match on a non-placeholder symbol name.
    ExactName,
}

/// A verified pair of corresponding symbols between left and right inputs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatchedSymbol {
    /// Symbol from the left (baseline) binary.
    pub left: SymbolEntry,
    /// Symbol from the right (target) binary.
    pub right: SymbolEntry,
    /// Matching stage that paired these two symbols.
    pub basis: MatchBasis,
}

/// Ambiguous group of symbols that could not be uniquely paired without guessing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnresolvedGroup {
    /// Distinguishing key for the ambiguous group (e.g. `sha256:<hex>` or `name:<ident>`).
    pub key: String,
    /// Number of symbols from the left input in this ambiguous group.
    pub left_count: usize,
    /// Number of symbols from the right input in this ambiguous group.
    pub right_count: usize,
    /// Plain-English explanation of why the group was not matched.
    pub reason: String,
}

/// Structured output of disciplined two-binary symbol matching.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffReport {
    /// Uniquely paired symbols.
    pub matched: Vec<MatchedSymbol>,
    /// Unmatched symbols present only in the left input.
    pub only_left: Vec<SymbolEntry>,
    /// Unmatched symbols present only in the right input.
    pub only_right: Vec<SymbolEntry>,
    /// Ambiguous groups withheld from matching to avoid guessing.
    pub unresolved: Vec<UnresolvedGroup>,
    /// Honest coverage status of the diff.
    pub coverage: Coverage,
    /// Explicit limitations affecting completeness or precision.
    pub limitations: Vec<Limitation>,
}

/// Matches two symbol tables using deterministic unique-hash and unique-name stages.
#[must_use]
pub fn match_symbols(left: &[SymbolEntry], right: &[SymbolEntry]) -> DiffReport {
    if left.is_empty() && right.is_empty() {
        return DiffReport {
            matched: Vec::new(),
            only_left: Vec::new(),
            only_right: Vec::new(),
            unresolved: Vec::new(),
            coverage: Coverage::Unknown,
            limitations: vec![Limitation::new(
                "empty_symbol_inputs",
                "Both left and right symbol tables are empty; no comparison could be made.",
            )],
        };
    }

    let mut left_used = vec![false; left.len()];
    let mut right_used = vec![false; right.len()];
    let mut matched = Vec::new();
    let mut unresolved = Vec::new();
    let mut missing_hashes = 0usize;

    // Stage 1: unique exact body_sha256 matching.
    let mut by_hash: BTreeMap<&str, (Vec<usize>, Vec<usize>)> = BTreeMap::new();
    for (idx, sym) in left.iter().enumerate() {
        match sym.body_sha256.as_deref() {
            Some(hash) if !hash.is_empty() => {
                by_hash.entry(hash).or_default().0.push(idx);
            }
            _ => {
                missing_hashes = missing_hashes.saturating_add(1);
            }
        }
    }
    for (idx, sym) in right.iter().enumerate() {
        match sym.body_sha256.as_deref() {
            Some(hash) if !hash.is_empty() => {
                by_hash.entry(hash).or_default().1.push(idx);
            }
            _ => {
                missing_hashes = missing_hashes.saturating_add(1);
            }
        }
    }

    for (hash, (l_idxs, r_idxs)) in by_hash {
        if l_idxs.len() == 1 && r_idxs.len() == 1 {
            let li = l_idxs[0];
            let ri = r_idxs[0];
            left_used[li] = true;
            right_used[ri] = true;
            matched.push(MatchedSymbol {
                left: left[li].clone(),
                right: right[ri].clone(),
                basis: MatchBasis::BodySha256,
            });
        } else if !l_idxs.is_empty() && !r_idxs.is_empty() {
            for &li in &l_idxs {
                left_used[li] = true;
            }
            for &ri in &r_idxs {
                right_used[ri] = true;
            }
            unresolved.push(UnresolvedGroup {
                key: format!("sha256:{hash}"),
                left_count: l_idxs.len(),
                right_count: r_idxs.len(),
                reason: "Multiple symbols share identical body_sha256; withheld to avoid Cartesian guessing.".to_string(),
            });
        }
    }

    // Stage 2: unique exact non-placeholder name matching on remaining symbols.
    let mut by_name: BTreeMap<&str, (Vec<usize>, Vec<usize>)> = BTreeMap::new();
    for (idx, sym) in left.iter().enumerate() {
        if !left_used[idx] && !is_placeholder_symbol_name(&sym.name) {
            by_name.entry(sym.name.as_str()).or_default().0.push(idx);
        }
    }
    for (idx, sym) in right.iter().enumerate() {
        if !right_used[idx] && !is_placeholder_symbol_name(&sym.name) {
            by_name.entry(sym.name.as_str()).or_default().1.push(idx);
        }
    }

    for (name, (l_idxs, r_idxs)) in by_name {
        if l_idxs.len() == 1 && r_idxs.len() == 1 {
            let li = l_idxs[0];
            let ri = r_idxs[0];
            left_used[li] = true;
            right_used[ri] = true;
            matched.push(MatchedSymbol {
                left: left[li].clone(),
                right: right[ri].clone(),
                basis: MatchBasis::ExactName,
            });
        } else if !l_idxs.is_empty() && !r_idxs.is_empty() {
            for &li in &l_idxs {
                left_used[li] = true;
            }
            for &ri in &r_idxs {
                right_used[ri] = true;
            }
            unresolved.push(UnresolvedGroup {
                key: format!("name:{name}"),
                left_count: l_idxs.len(),
                right_count: r_idxs.len(),
                reason: "Multiple remaining symbols share the same exact name; withheld to avoid ambiguous pairing.".to_string(),
            });
        }
    }

    let only_left: Vec<SymbolEntry> = left
        .iter()
        .enumerate()
        .filter(|(idx, _)| !left_used[*idx])
        .map(|(_, sym)| sym.clone())
        .collect();
    let only_right: Vec<SymbolEntry> = right
        .iter()
        .enumerate()
        .filter(|(idx, _)| !right_used[*idx])
        .map(|(_, sym)| sym.clone())
        .collect();

    let mut limitations = Vec::new();
    if left.is_empty() || right.is_empty() {
        limitations.push(Limitation::new(
            "one_sided_symbol_input",
            "One symbol table was empty, so cross-binary pairing could not be evaluated.",
        ));
    }
    if !unresolved.is_empty() {
        limitations.push(Limitation::with_recovery(
            "unresolved_ambiguous_symbols",
            format!(
                "{} symbol group(s) had duplicate body hashes or names and were left unresolved.",
                unresolved.len()
            ),
            "Inspect call-graph neighbors or instruction-level context to disambiguate.",
        ));
    }
    if missing_hashes > 0 {
        limitations.push(Limitation::with_recovery(
            "missing_body_sha256",
            format!(
                "{missing_hashes} symbol(s) lacked a body_sha256 digest and could not participate in Stage 1 body matching."
            ),
            "Provide normalized body hashes from disassembly for stronger cross-version pairing.",
        ));
    }

    let coverage = if !left.is_empty()
        && !right.is_empty()
        && unresolved.is_empty()
        && missing_hashes == 0
    {
        Coverage::Complete
    } else {
        Coverage::Partial
    };

    DiffReport {
        matched,
        only_left,
        only_right,
        unresolved,
        coverage,
        limitations,
    }
}

fn is_placeholder_symbol_name(name: &str) -> bool {
    name.is_empty()
        || name.starts_with("FUN_")
        || name.starts_with("fun_")
        || name.starts_with("sub_")
        || name.starts_with("SUB_")
}

/// Content digest metadata for a single file in an extracted directory tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDigest {
    /// Normalized relative path within the extracted tree.
    pub rel_path: String,
    /// Hex-encoded SHA-256 digest of the file contents.
    pub sha256: String,
    /// File size in bytes.
    pub size: u64,
}

/// Summary of file-level additions, removals, modifications, and unchanged entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TreeDiffReport {
    /// Count of files present on both sides with identical SHA-256 and size.
    pub unchanged: usize,
    /// Sorted relative paths whose SHA-256 or size changed between left and right.
    pub modified: Vec<String>,
    /// Sorted relative paths present only in the right tree.
    pub added: Vec<String>,
    /// Sorted relative paths present only in the left tree.
    pub removed: Vec<String>,
    /// Honest coverage status for the file-tree comparison.
    pub coverage: Coverage,
}

/// Compares two file-digest slices by relative path, SHA-256 digest, and byte size.
#[must_use]
pub fn diff_file_trees(left: &[FileDigest], right: &[FileDigest]) -> TreeDiffReport {
    if left.is_empty() && right.is_empty() {
        return TreeDiffReport {
            unchanged: 0,
            modified: Vec::new(),
            added: Vec::new(),
            removed: Vec::new(),
            coverage: Coverage::Unknown,
        };
    }

    let mut had_duplicate_path = false;
    let mut left_map: BTreeMap<&str, &FileDigest> = BTreeMap::new();
    for entry in left {
        if left_map.insert(entry.rel_path.as_str(), entry).is_some() {
            had_duplicate_path = true;
        }
    }

    let mut right_map: BTreeMap<&str, &FileDigest> = BTreeMap::new();
    for entry in right {
        if right_map.insert(entry.rel_path.as_str(), entry).is_some() {
            had_duplicate_path = true;
        }
    }

    let mut unchanged = 0usize;
    let mut modified = Vec::new();
    let mut removed = Vec::new();
    let mut added = Vec::new();

    for (path, l_entry) in &left_map {
        match right_map.get(path) {
            Some(r_entry) => {
                if l_entry.sha256 == r_entry.sha256 && l_entry.size == r_entry.size {
                    unchanged = unchanged.saturating_add(1);
                } else {
                    modified.push((*path).to_string());
                }
            }
            None => {
                removed.push((*path).to_string());
            }
        }
    }

    for path in right_map.keys() {
        if !left_map.contains_key(path) {
            added.push((*path).to_string());
        }
    }

    let coverage = if had_duplicate_path {
        Coverage::Partial
    } else {
        Coverage::Complete
    };

    TreeDiffReport {
        unchanged,
        modified,
        added,
        removed,
        coverage,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sym(name: &str, addr: &str, size: u64, hash: Option<&str>) -> SymbolEntry {
        SymbolEntry {
            name: name.to_string(),
            address: addr.to_string(),
            size,
            body_sha256: hash.map(str::to_string),
        }
    }

    #[test]
    fn matches_unique_hashes_then_unique_names_and_excludes_placeholders() {
        let left = vec![
            sym("FUN_00401000", "0x401000", 64, Some("h_unique")),
            sym("verify_license", "0x402000", 120, Some("h_old")),
            sym("sub_403000", "0x403000", 40, Some("h_left_only")),
        ];
        let right = vec![
            sym("FUN_00501000", "0x501000", 64, Some("h_unique")),
            sym("verify_license", "0x502000", 136, Some("h_new")),
            sym("sub_403000", "0x503000", 48, Some("h_right_only")),
        ];

        let report = match_symbols(&left, &right);
        assert_eq!(report.coverage, Coverage::Complete);
        assert!(report.limitations.is_empty());
        assert!(report.unresolved.is_empty());
        assert_eq!(report.matched.len(), 2);

        assert!(report.matched.iter().any(|m| {
            m.basis == MatchBasis::BodySha256
                && m.left.name == "FUN_00401000"
                && m.right.name == "FUN_00501000"
        }));
        assert!(report.matched.iter().any(|m| {
            m.basis == MatchBasis::ExactName
                && m.left.name == "verify_license"
                && m.right.name == "verify_license"
        }));

        // Placeholder `sub_403000` must NOT be matched by name when hashes differ.
        assert_eq!(report.only_left.len(), 1);
        assert_eq!(report.only_left[0].name, "sub_403000");
        assert_eq!(report.only_right.len(), 1);
        assert_eq!(report.only_right[0].name, "sub_403000");
    }

    #[test]
    fn duplicate_hashes_and_duplicate_names_go_to_unresolved_without_guessing() {
        let left = vec![
            sym("stub_a", "0x10", 8, Some("dup_hash")),
            sym("stub_b", "0x20", 8, Some("dup_hash")),
            sym("init", "0x30", 16, None),
            sym("init", "0x40", 24, None),
        ];
        let right = vec![
            sym("stub_x", "0x110", 8, Some("dup_hash")),
            sym("init", "0x130", 16, None),
        ];

        let report = match_symbols(&left, &right);
        assert_eq!(report.coverage, Coverage::Partial);
        assert!(report.matched.is_empty());
        assert_eq!(report.unresolved.len(), 2);
        assert!(
            report
                .unresolved
                .iter()
                .any(|u| u.key == "sha256:dup_hash" && u.left_count == 2 && u.right_count == 1)
        );
        assert!(
            report
                .unresolved
                .iter()
                .any(|u| u.key == "name:init" && u.left_count == 2 && u.right_count == 1)
        );

        // Exact symbol accounting partition check.
        let left_accounted = report.matched.len()
            + report
                .unresolved
                .iter()
                .map(|u| u.left_count)
                .sum::<usize>()
            + report.only_left.len();
        let right_accounted = report.matched.len()
            + report
                .unresolved
                .iter()
                .map(|u| u.right_count)
                .sum::<usize>()
            + report.only_right.len();
        assert_eq!(left_accounted, left.len());
        assert_eq!(right_accounted, right.len());
    }

    #[test]
    fn empty_symbol_inputs_report_unknown_coverage() {
        let report = match_symbols(&[], &[]);
        assert_eq!(report.coverage, Coverage::Unknown);
        assert!(report.matched.is_empty());
        assert!(!report.limitations.is_empty());
    }

    #[test]
    fn diffs_file_trees_deterministically() {
        let left = vec![
            FileDigest {
                rel_path: "app/main.js".to_string(),
                sha256: "aaa".to_string(),
                size: 100,
            },
            FileDigest {
                rel_path: "app/old.js".to_string(),
                sha256: "bbb".to_string(),
                size: 50,
            },
            FileDigest {
                rel_path: "app/same.js".to_string(),
                sha256: "ccc".to_string(),
                size: 20,
            },
        ];
        let right = vec![
            FileDigest {
                rel_path: "app/main.js".to_string(),
                sha256: "aaa_v2".to_string(),
                size: 112,
            },
            FileDigest {
                rel_path: "app/new.js".to_string(),
                sha256: "ddd".to_string(),
                size: 75,
            },
            FileDigest {
                rel_path: "app/same.js".to_string(),
                sha256: "ccc".to_string(),
                size: 20,
            },
        ];

        let tree = diff_file_trees(&left, &right);
        assert_eq!(tree.coverage, Coverage::Complete);
        assert_eq!(tree.unchanged, 1);
        assert_eq!(tree.modified, vec!["app/main.js".to_string()]);
        assert_eq!(tree.added, vec!["app/new.js".to_string()]);
        assert_eq!(tree.removed, vec!["app/old.js".to_string()]);

        let empty_tree = diff_file_trees(&[], &[]);
        assert_eq!(empty_tree.coverage, Coverage::Unknown);
        assert_eq!(empty_tree.unchanged, 0);
    }
}
