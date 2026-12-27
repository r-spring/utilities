//! Static JavaScript and Electron semantic architecture graph extractor.
//!
//! Performs deterministic, pure line-by-line scanning of in-memory JS/TS source
//! files to recover Electron `BrowserWindow` / preload bindings, `contextBridge`
//! APIs, IPC channels, network endpoints, `child_process` invocations, and
//! `.node` native addons without executing untrusted code or relying on regex
//! backtracking.

use std::collections::BTreeSet;
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

use crate::coverage::{Coverage, Limitation};

/// Semantic role of a node in a static JavaScript / Electron application graph.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JsNodeKind {
    /// A scanned JavaScript or TypeScript source file.
    Module,
    /// An Electron preload script referenced by a `BrowserWindow`.
    Preload,
    /// A global API exposed via `contextBridge.exposeInMainWorld`.
    ContextBridgeApi,
    /// An Electron IPC channel (`ipcMain` / `ipcRenderer`).
    IpcChannel,
    /// A network endpoint URL or HTTP client target path.
    Endpoint,
    /// A child process command invoked via `child_process`.
    ChildProcess,
    /// A native N-API / node-gyp `.node` binary addon.
    NativeAddon,
    /// An Electron `BrowserWindow` instance.
    BrowserWindow,
}

/// A single statically extracted node in a JavaScript / Electron graph.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsGraphNode {
    /// Semantic category of the discovered entity.
    pub kind: JsNodeKind,
    /// Canonical label (path, channel name, API name, URL, command, or window ID).
    pub label: String,
    /// Source file where the entity was first observed.
    pub source_file: String,
    /// 1-based line number where the entity was first observed.
    pub line: usize,
}

/// A directed semantic relationship discovered between two graph entities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsGraphEdge {
    /// Source node label (typically a module path or `BrowserWindow` label).
    pub from: String,
    /// Destination node label.
    pub to: String,
    /// Relation verb (e.g. `loads_preload`, `exposes_api`, `handles_ipc`, `invokes_ipc`,
    /// `calls_endpoint`, `spawns_process`, `loads_addon`).
    pub relation: String,
    /// Source file where the relationship was observed.
    pub source_file: String,
    /// 1-based line number where the relationship was observed.
    pub line: usize,
}

/// Aggregated semantic graph extracted from a set of JS/TS source files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsApplicationGraph {
    /// Number of source files actually scanned (bounded by `max_files`).
    pub files_scanned: usize,
    /// Deduplicated semantic nodes in deterministic discovery order.
    pub nodes: Vec<JsGraphNode>,
    /// Deduplicated directed relationships in deterministic discovery order.
    pub edges: Vec<JsGraphEdge>,
    /// Honest coverage indicator reflecting whether any cap or empty input applied.
    pub coverage: Coverage,
    /// Explicit limitations explaining any omitted files or partial visibility.
    pub limitations: Vec<Limitation>,
}

struct GraphBuilder {
    nodes: Vec<JsGraphNode>,
    edges: Vec<JsGraphEdge>,
    seen_nodes: BTreeSet<(JsNodeKind, String)>,
    seen_edges: BTreeSet<(String, String, String)>,
}

impl GraphBuilder {
    fn new() -> Self {
        Self {
            nodes: Vec::new(),
            edges: Vec::new(),
            seen_nodes: BTreeSet::new(),
            seen_edges: BTreeSet::new(),
        }
    }

    fn add_node(&mut self, kind: JsNodeKind, label: String, source_file: &str, line: usize) {
        if label.is_empty() {
            return;
        }
        if self.seen_nodes.insert((kind, label.clone())) {
            self.nodes.push(JsGraphNode {
                kind,
                label,
                source_file: source_file.to_string(),
                line,
            });
        }
    }

    fn add_edge(
        &mut self,
        from: &str,
        to: &str,
        relation: &str,
        source_file: &str,
        line: usize,
    ) {
        if from.is_empty() || to.is_empty() || relation.is_empty() {
            return;
        }
        let key = (from.to_string(), to.to_string(), relation.to_string());
        if self.seen_edges.insert(key) {
            self.edges.push(JsGraphEdge {
                from: from.to_string(),
                to: to.to_string(),
                relation: relation.to_string(),
                source_file: source_file.to_string(),
                line,
            });
        }
    }
}

/// Statically analyzes `(path, source)` JavaScript / TypeScript pairs into an application graph.
///
/// Honors `max_files`: if `files.len() > max_files`, only the first `max_files`
/// entries are scanned and the returned graph reports [`Coverage::Partial`] with
/// an explicit `max_files_reached` limitation.
#[must_use]
pub fn analyze_js_sources(files: &[(&str, &str)], max_files: usize) -> JsApplicationGraph {
    if files.is_empty() {
        return JsApplicationGraph {
            files_scanned: 0,
            nodes: Vec::new(),
            edges: Vec::new(),
            coverage: Coverage::Unknown,
            limitations: vec![Limitation::new(
                "no_js_sources",
                "No JavaScript or TypeScript source files were provided for static graph analysis.",
            )],
        };
    }

    let capped = files.len() > max_files;
    let scan_count = if capped { max_files } else { files.len() };
    let mut builder = GraphBuilder::new();

    for &(path, content) in &files[..scan_count] {
        builder.add_node(JsNodeKind::Module, path.to_string(), path, 1);
        scan_single_file(path, content, &mut builder);
    }

    let mut limitations = Vec::new();
    let coverage = if capped {
        limitations.push(Limitation::with_recovery(
            "max_files_reached",
            format!(
                "Scanned {scan_count} of {} JS/TS source files due to max_files cap ({max_files}).",
                files.len()
            ),
            "Increase max_files or filter to specific directories to inspect remaining files.",
        ));
        Coverage::Partial
    } else {
        Coverage::Complete
    };

    JsApplicationGraph {
        files_scanned: scan_count,
        nodes: builder.nodes,
        edges: builder.edges,
        coverage,
        limitations,
    }
}

fn scan_single_file(path: &str, content: &str, builder: &mut GraphBuilder) {
    let has_child_process = content.contains("child_process");
    let mut active_window: Option<String> = None;
    let mut saw_child_process_call = false;
    let mut child_process_import_line: Option<usize> = None;

    for (idx, raw_line) in content.lines().enumerate() {
        let line_no = idx.saturating_add(1);
        let trimmed = raw_line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with("/*")
            || trimmed.starts_with("* ")
            || trimmed == "*"
        {
            continue;
        }

        // 1. Electron BrowserWindow creation
        if let Some(pos) = raw_line.find("new BrowserWindow") {
            let win_label = extract_assigned_ident(&raw_line[..pos])
                .unwrap_or_else(|| format!("BrowserWindow@{path}:{line_no}"));
            builder.add_node(JsNodeKind::BrowserWindow, win_label.clone(), path, line_no);
            builder.add_edge(path, &win_label, "creates_window", path, line_no);
            active_window = Some(win_label);
        }

        // 2. Electron preload script binding
        if let Some(preload_value) = extract_preload_value(raw_line) {
            let source_entity = active_window.as_deref().unwrap_or(path);
            builder.add_node(JsNodeKind::Preload, preload_value.clone(), path, line_no);
            builder.add_edge(
                source_entity,
                &preload_value,
                "loads_preload",
                path,
                line_no,
            );
        }

        // 3. contextBridge.exposeInMainWorld('apiName', ...)
        for after in find_all_after(raw_line, "contextBridge.exposeInMainWorld") {
            if let Some(paren_pos) = after.find('(')
                && let Some(api_name) = extract_first_quoted(&after[paren_pos + 1..])
            {
                builder.add_node(
                    JsNodeKind::ContextBridgeApi,
                    api_name.clone(),
                    path,
                    line_no,
                );
                builder.add_edge(path, &api_name, "exposes_api", path, line_no);
            }
        }

        // 4. Electron IPC channels (ipcMain & ipcRenderer)
        const IPC_PATTERNS: [(&str, &str); 7] = [
            ("ipcMain.handle(", "handles_ipc"),
            ("ipcMain.handleOnce(", "handles_ipc"),
            ("ipcMain.on(", "handles_ipc"),
            ("ipcMain.once(", "handles_ipc"),
            ("ipcRenderer.invoke(", "invokes_ipc"),
            ("ipcRenderer.send(", "invokes_ipc"),
            ("ipcRenderer.sendSync(", "invokes_ipc"),
        ];
        for (pattern, relation) in IPC_PATTERNS {
            for after in find_all_after(raw_line, pattern) {
                if let Some(channel) = extract_leading_quoted(after) {
                    builder.add_node(JsNodeKind::IpcChannel, channel.clone(), path, line_no);
                    builder.add_edge(path, &channel, relation, path, line_no);
                }
            }
        }

        // 5. Network endpoints (literal URLs and fetch / axios calls)
        for url in extract_literal_urls(raw_line) {
            builder.add_node(JsNodeKind::Endpoint, url.clone(), path, line_no);
            builder.add_edge(path, &url, "calls_endpoint", path, line_no);
        }
        for endpoint in extract_http_client_targets(raw_line) {
            builder.add_node(JsNodeKind::Endpoint, endpoint.clone(), path, line_no);
            builder.add_edge(path, &endpoint, "calls_endpoint", path, line_no);
        }

        // 6. child_process execution
        if child_process_import_line.is_none() && raw_line.contains("child_process") {
            child_process_import_line = Some(line_no);
        }
        for cmd in extract_child_process_calls(raw_line, has_child_process) {
            saw_child_process_call = true;
            builder.add_node(JsNodeKind::ChildProcess, cmd.clone(), path, line_no);
            builder.add_edge(path, &cmd, "spawns_process", path, line_no);
        }

        // 7. Native .node binary addons
        for literal in extract_all_quoted(raw_line) {
            if literal.len() > 5 && literal.ends_with(".node") {
                builder.add_node(JsNodeKind::NativeAddon, literal.clone(), path, line_no);
                builder.add_edge(path, &literal, "loads_addon", path, line_no);
            }
        }
    }

    if let Some(import_line) = child_process_import_line
        && !saw_child_process_call
    {
        builder.add_node(
            JsNodeKind::ChildProcess,
            "child_process".to_string(),
            path,
            import_line,
        );
        builder.add_edge(path, "child_process", "spawns_process", path, import_line);
    }
}

/// Renders a compact, scannable Markdown architectural report from a [`JsApplicationGraph`].
#[must_use]
pub fn render_architecture_markdown(graph: &JsApplicationGraph) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "# JavaScript / Electron Architecture");
    let _ = writeln!(out);
    let _ = writeln!(out, "- Files scanned: {}", graph.files_scanned);
    let _ = writeln!(out, "- Nodes discovered: {}", graph.nodes.len());
    let _ = writeln!(out, "- Edges discovered: {}", graph.edges.len());
    let _ = writeln!(out, "- Coverage: {}", coverage_label(graph.coverage));

    write_section(
        &mut out,
        "Electron Windows & Preloads",
        graph,
        &[JsNodeKind::BrowserWindow, JsNodeKind::Preload],
    );
    write_section(
        &mut out,
        "ContextBridge APIs",
        graph,
        &[JsNodeKind::ContextBridgeApi],
    );
    write_section(&mut out, "IPC Channels", graph, &[JsNodeKind::IpcChannel]);
    write_section(&mut out, "Network Endpoints", graph, &[JsNodeKind::Endpoint]);
    write_section(
        &mut out,
        "Child Processes",
        graph,
        &[JsNodeKind::ChildProcess],
    );
    write_section(
        &mut out,
        "Native Addons",
        graph,
        &[JsNodeKind::NativeAddon],
    );

    let _ = writeln!(out);
    let _ = writeln!(out, "## Coverage & Limitations");
    let _ = writeln!(out);
    let _ = writeln!(out, "- Coverage: `{}`", coverage_label(graph.coverage));
    if graph.limitations.is_empty() {
        let _ = writeln!(out, "- Limitations: none recorded.");
    } else {
        for lim in &graph.limitations {
            let _ = writeln!(out, "- `{}`: {}", lim.code, lim.message);
        }
    }

    out
}

fn write_section(
    out: &mut String,
    title: &str,
    graph: &JsApplicationGraph,
    kinds: &[JsNodeKind],
) {
    let _ = writeln!(out);
    let _ = writeln!(out, "## {title}");
    let _ = writeln!(out);
    let mut count = 0usize;
    for node in &graph.nodes {
        if kinds.contains(&node.kind) {
            count = count.saturating_add(1);
            if kinds.len() > 1 {
                let _ = writeln!(
                    out,
                    "- [{}] `{}` (`{}:{}`)",
                    node_kind_label(node.kind),
                    node.label,
                    node.source_file,
                    node.line
                );
            } else {
                let _ = writeln!(
                    out,
                    "- `{}` (`{}:{}`)",
                    node.label, node.source_file, node.line
                );
            }
        }
    }
    if count == 0 {
        let _ = writeln!(out, "- None observed.");
    }
}

const fn coverage_label(coverage: Coverage) -> &'static str {
    match coverage {
        Coverage::Complete => "complete",
        Coverage::Partial => "partial",
        Coverage::Unknown => "unknown",
        Coverage::Unavailable => "unavailable",
    }
}

const fn node_kind_label(kind: JsNodeKind) -> &'static str {
    match kind {
        JsNodeKind::Module => "module",
        JsNodeKind::Preload => "preload",
        JsNodeKind::ContextBridgeApi => "context_bridge_api",
        JsNodeKind::IpcChannel => "ipc_channel",
        JsNodeKind::Endpoint => "endpoint",
        JsNodeKind::ChildProcess => "child_process",
        JsNodeKind::NativeAddon => "native_addon",
        JsNodeKind::BrowserWindow => "browser_window",
    }
}

fn find_all_after<'a>(haystack: &'a str, needle: &str) -> Vec<&'a str> {
    let mut results = Vec::new();
    let mut offset = 0usize;
    while offset <= haystack.len() {
        let Some(rel) = haystack[offset..].find(needle) else {
            break;
        };
        let after_idx = offset + rel + needle.len();
        if after_idx <= haystack.len() {
            results.push(&haystack[after_idx..]);
        }
        offset = after_idx;
    }
    results
}

fn extract_assigned_ident(prefix: &str) -> Option<String> {
    let trimmed = prefix.trim_end();
    let before_eq = trimmed.strip_suffix('=')?.trim_end();
    let ident: String = before_eq
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$' || *c == '.')
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    if ident.is_empty() {
        None
    } else {
        Some(ident)
    }
}

fn extract_preload_value(line: &str) -> Option<String> {
    let mut search_from = 0usize;
    while search_from < line.len() {
        let rel = line[search_from..].find("preload")?;
        let key_start = search_from + rel;
        let boundary_ok = if key_start == 0 {
            true
        } else {
            let prev = line.as_bytes()[key_start - 1];
            !is_ident_byte(prev)
        };
        let after_key = &line[key_start + "preload".len()..];
        let trimmed_after = after_key.trim_start();
        if boundary_ok && let Some(rest) = trimmed_after.strip_prefix(':') {
            let parts = extract_all_quoted(rest);
            if parts.is_empty() {
                return None;
            }
            if parts.len() == 1 {
                return parts.into_iter().next();
            }
            return Some(parts.join("/"));
        }
        search_from = key_start + "preload".len();
    }
    None
}

fn extract_leading_quoted(s: &str) -> Option<String> {
    let trimmed = s.trim_start();
    let first = trimmed.as_bytes().first().copied()?;
    if first == b'\'' || first == b'"' || first == b'`' {
        extract_quoted_from(trimmed)
    } else {
        None
    }
}

fn extract_first_quoted(s: &str) -> Option<String> {
    for (idx, b) in s.bytes().enumerate() {
        if b == b'\'' || b == b'"' || b == b'`' {
            return extract_quoted_from(&s[idx..]);
        }
    }
    None
}

fn extract_all_quoted(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            break;
        }
        if b == b'\'' || b == b'"' || b == b'`' {
            if let Some((val, next_i)) = parse_quoted_slice(s, i) {
                if !val.is_empty() {
                    out.push(val);
                }
                i = next_i;
                continue;
            }
            break;
        }
        i += 1;
    }
    out
}

fn extract_quoted_from(s: &str) -> Option<String> {
    let (val, _) = parse_quoted_slice(s, 0)?;
    if val.is_empty() {
        None
    } else {
        Some(val)
    }
}

fn parse_quoted_slice(s: &str, start: usize) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    let quote = *bytes.get(start)?;
    let mut i = start + 1;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if escaped {
            escaped = false;
            i += 1;
            continue;
        }
        if b == b'\\' {
            escaped = true;
            i += 1;
            continue;
        }
        if b == quote {
            let content = &s[start + 1..i];
            return Some((content.to_string(), i + 1));
        }
        i += 1;
    }
    None
}

fn extract_literal_urls(line: &str) -> Vec<String> {
    const SCHEMES: [&str; 4] = ["https://", "http://", "wss://", "ws://"];
    let mut urls = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let mut matched_scheme: Option<&str> = None;
        for scheme in SCHEMES {
            if bytes[i..].starts_with(scheme.as_bytes()) {
                matched_scheme = Some(scheme);
                break;
            }
        }
        let Some(scheme) = matched_scheme else {
            i += 1;
            continue;
        };
        let mut end = i + scheme.len();
        while end < bytes.len() {
            let b = bytes[end];
            if b.is_ascii_whitespace()
                || matches!(
                    b,
                    b'\'' | b'"' | b'`' | b')' | b']' | b'}' | b'<' | b'>' | b',' | b';'
                )
            {
                break;
            }
            end += 1;
        }
        let candidate = line[i..end].trim_end_matches('.');
        if candidate.len() > scheme.len() {
            urls.push(candidate.to_string());
        }
        i = end;
    }
    urls
}

fn extract_http_client_targets(line: &str) -> Vec<String> {
    const PATTERNS: [&str; 8] = [
        "fetch(",
        "axios(",
        "axios.get(",
        "axios.post(",
        "axios.put(",
        "axios.delete(",
        "axios.patch(",
        "axios.request(",
    ];
    let mut targets = Vec::new();
    for pat in PATTERNS {
        let mut offset = 0usize;
        while offset < line.len() {
            let Some(rel) = line[offset..].find(pat) else {
                break;
            };
            let pos = offset + rel;
            let boundary_ok = if pos == 0 {
                true
            } else {
                !is_ident_byte(line.as_bytes()[pos - 1])
            };
            let after = &line[pos + pat.len()..];
            if boundary_ok && let Some(target) = extract_leading_quoted(after) {
                targets.push(target);
            }
            offset = pos + pat.len();
        }
    }
    targets
}

fn extract_child_process_calls(line: &str, has_child_process: bool) -> Vec<String> {
    const QUALIFIED: [&str; 7] = [
        "child_process.exec(",
        "child_process.execSync(",
        "child_process.execFile(",
        "child_process.execFileSync(",
        "child_process.spawn(",
        "child_process.spawnSync(",
        "child_process.fork(",
    ];
    const ALWAYS_SAFE_BARE: [(&str, &str); 3] = [
        ("execFile(", "execFile"),
        ("execFileSync(", "execFileSync"),
        ("spawnSync(", "spawnSync"),
    ];
    const IMPORT_GATED_BARE: [(&str, &str); 4] = [
        ("exec(", "exec"),
        ("execSync(", "execSync"),
        ("spawn(", "spawn"),
        ("fork(", "fork"),
    ];

    let mut calls = Vec::new();
    let mut matched_positions = BTreeSet::new();

    for pat in QUALIFIED {
        let mut offset = 0usize;
        while offset < line.len() {
            let Some(rel) = line[offset..].find(pat) else {
                break;
            };
            let pos = offset + rel;
            let open_paren = pos + pat.len() - 1;
            if matched_positions.insert(open_paren) {
                let after = &line[pos + pat.len()..];
                let fn_name = pat
                    .trim_start_matches("child_process.")
                    .trim_end_matches('(');
                let label = extract_leading_quoted(after)
                    .unwrap_or_else(|| format!("{fn_name}(<dynamic>)"));
                calls.push(label);
            }
            offset = pos + pat.len();
        }
    }

    for (pat, fn_name) in ALWAYS_SAFE_BARE {
        collect_bare_call(line, pat, fn_name, &mut matched_positions, &mut calls);
    }
    if has_child_process {
        for (pat, fn_name) in IMPORT_GATED_BARE {
            collect_bare_call(line, pat, fn_name, &mut matched_positions, &mut calls);
        }
    }

    calls
}

fn collect_bare_call(
    line: &str,
    pat: &str,
    fn_name: &str,
    matched_positions: &mut BTreeSet<usize>,
    calls: &mut Vec<String>,
) {
    let mut offset = 0usize;
    while offset < line.len() {
        let Some(rel) = line[offset..].find(pat) else {
            break;
        };
        let pos = offset + rel;
        let boundary_ok = if pos == 0 {
            true
        } else {
            !is_ident_byte(line.as_bytes()[pos - 1])
        };
        let open_paren = pos + pat.len() - 1;
        if boundary_ok && matched_positions.insert(open_paren) {
            let after = &line[pos + pat.len()..];
            let label =
                extract_leading_quoted(after).unwrap_or_else(|| format!("{fn_name}(<dynamic>)"));
            calls.push(label);
        }
        offset = pos + pat.len();
    }
}

const fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_electron_ipc_endpoints_child_process_and_addons() {
        let main_js = r#"
const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('child_process');
const nativeCrypto = require('./build/Release/crypto_helper.node');

function createWindow() {
  const mainWin = new BrowserWindow({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });
}

ipcMain.handle('vault:unlock', async (_e, pin) => {
  spawn('openssl', ['dgst', '-sha256']);
  return fetch('https://api.example.com/v1/verify');
});
"#;
        let preload_js = r#"
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('vaultApi', {
  unlock: (pin) => ipcRenderer.invoke('vault:unlock', pin),
});
"#;

        let graph = analyze_js_sources(&[("main.js", main_js), ("preload.js", preload_js)], 10);
        assert_eq!(graph.files_scanned, 2);
        assert_eq!(graph.coverage, Coverage::Complete);
        assert!(graph.limitations.is_empty());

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
                .any(|n| n.kind == JsNodeKind::ContextBridgeApi && n.label == "vaultApi")
        );
        assert!(
            graph
                .nodes
                .iter()
                .any(|n| n.kind == JsNodeKind::IpcChannel && n.label == "vault:unlock")
        );
        assert!(graph.nodes.iter().any(|n| {
            n.kind == JsNodeKind::Endpoint && n.label == "https://api.example.com/v1/verify"
        }));
        assert!(
            graph
                .nodes
                .iter()
                .any(|n| n.kind == JsNodeKind::ChildProcess && n.label == "openssl")
        );
        assert!(graph.nodes.iter().any(|n| {
            n.kind == JsNodeKind::NativeAddon && n.label == "./build/Release/crypto_helper.node"
        }));

        assert!(
            graph
                .edges
                .iter()
                .any(|e| e.from == "mainWin" && e.to == "preload.js" && e.relation == "loads_preload")
        );
        assert!(
            graph
                .edges
                .iter()
                .any(|e| e.from == "preload.js" && e.to == "vaultApi" && e.relation == "exposes_api")
        );
        assert!(
            graph
                .edges
                .iter()
                .any(|e| e.from == "main.js" && e.to == "vault:unlock" && e.relation == "handles_ipc")
        );
        assert!(
            graph.edges.iter().any(|e| {
                e.from == "preload.js" && e.to == "vault:unlock" && e.relation == "invokes_ipc"
            })
        );

        let md = render_architecture_markdown(&graph);
        assert!(md.contains("# JavaScript / Electron Architecture"));
        assert!(md.contains("## Electron Windows & Preloads"));
        assert!(md.contains("vault:unlock"));
        assert!(md.contains("crypto_helper.node"));
    }

    #[test]
    fn enforces_max_files_cap_with_partial_coverage_and_limitation() {
        let files = [
            ("a.js", "fetch('https://a.example/api');"),
            ("b.js", "fetch('https://b.example/api');"),
            ("c.js", "fetch('https://c.example/api');"),
        ];
        let graph = analyze_js_sources(&files, 2);
        assert_eq!(graph.files_scanned, 2);
        assert_eq!(graph.coverage, Coverage::Partial);
        assert!(
            graph
                .limitations
                .iter()
                .any(|l| l.code == "max_files_reached")
        );
        assert!(
            !graph
                .nodes
                .iter()
                .any(|n| n.label == "https://c.example/api")
        );
    }

    #[test]
    fn deduplicates_repeated_nodes_and_edges() {
        let js = r#"
ipcRenderer.send('ping');
ipcRenderer.send('ping');
const ws = new WebSocket('wss://stream.example.org/live');
const ws2 = new WebSocket('wss://stream.example.org/live');
"#;
        let graph = analyze_js_sources(&[("renderer.js", js)], 5);
        let ipc_count = graph
            .nodes
            .iter()
            .filter(|n| n.kind == JsNodeKind::IpcChannel && n.label == "ping")
            .count();
        let ws_count = graph
            .nodes
            .iter()
            .filter(|n| n.kind == JsNodeKind::Endpoint && n.label == "wss://stream.example.org/live")
            .count();
        assert_eq!(ipc_count, 1);
        assert_eq!(ws_count, 1);
    }

    #[test]
    fn empty_input_reports_unknown_coverage() {
        let graph = analyze_js_sources(&[], 10);
        assert_eq!(graph.files_scanned, 0);
        assert_eq!(graph.coverage, Coverage::Unknown);
        assert!(!graph.limitations.is_empty());
    }

    #[test]
    fn handles_multibyte_utf8_without_slicing_panics() {
        let js = "const greeting = 'café 🦀 https://utf8.example.com/api';\n";
        let graph = analyze_js_sources(&[("i18n.js", js)], 5);
        assert_eq!(graph.coverage, Coverage::Complete);
        assert!(graph.nodes.iter().any(|n| {
            n.kind == JsNodeKind::Endpoint && n.label == "https://utf8.example.com/api"
        }));
    }
}
