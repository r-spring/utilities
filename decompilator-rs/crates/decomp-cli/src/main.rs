//! Thin native CLI entrypoint (`decompilator`) for Decompilator-RS.
//!
//! Provides zero-MCP, budget-bounded static reverse-engineering commands:
//! - `identify`: classify format, layers, and coverage
//! - `open`: safely unpack into a SHA-256 cache with `INDEX.md` and `ARCHITECTURE.md`
//! - `inspect`: run pure `decomp-core` static analyzers bounded to 64 MiB
//! - `diff`: compare directory trees, files, or exported symbol JSON lists
//! - `native`: query the persistent headless Ghidra bridge
//! - `doctor`: inspect available external static tools

#![forbid(unsafe_code)]

use std::fmt::Write as FmtWrite;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::{Args, Parser, Subcommand, ValueEnum};
use decomp_core::budget::{DEFAULT_AGENT_OUTPUT_BYTES, ExtractionLimits, truncate_utf8_budget};
use decomp_core::coverage::{Coverage, Limitation};
use decomp_core::detect::{DetectionReport, FormatId, detect_bytes};
use decomp_core::diff::{SymbolEntry, diff_file_trees, match_symbols};
use decomp_core::formats::{
    detect_standalone_js, inspect_electron_fuses, parse_asar_header, parse_crx_header,
    parse_godot_pck, parse_sqlite_header,
};
use decomp_core::js_graph::{analyze_js_sources, render_architecture_markdown};
use decomp_core::model_scan::inspect_model_bytes;
use decomp_core::native_meta::inspect_native_bytes;
use decomp_io::ghidra::{GhidraConfig, GhidraSession};
use decomp_io::pipeline::{
    OpenOptions, OpenOutcome, collect_tree_digests, identify_path, open_path,
};
use decomp_io::runners::{RunnerOptions, RunnerOutcome, run_with_fallback};
use decomp_io::tools::run_doctor;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Maximum bytes read into memory for `inspect` and bounded file parsing (64 MiB).
const MAX_INSPECT_BYTES: u64 = 64 * 1024 * 1024;
/// Streaming buffer size for SHA-256 file hashing (64 KiB).
const HASH_CHUNK_BYTES: usize = 64 * 1024;
/// Maximum number of JS source files walked for `inspect js-graph <dir>`.
const MAX_JS_GRAPH_FILES: usize = 4_096;

const _: () = assert!(MAX_INSPECT_BYTES == 64 * 1024 * 1024);
const _: () = assert!(DEFAULT_AGENT_OUTPUT_BYTES >= 1024);

/// Thin CLI error type carrying a concise user-facing message.
#[derive(Debug)]
struct CliError {
    message: String,
}

impl CliError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CliError {}

impl From<io::Error> for CliError {
    fn from(err: io::Error) -> Self {
        Self::new(format!("I/O error: {err}"))
    }
}

impl From<serde_json::Error> for CliError {
    fn from(err: serde_json::Error) -> Self {
        Self::new(format!("JSON error: {err}"))
    }
}

/// Decompilator-RS: strictly static, verified-Rust reverse-engineering CLI.
#[derive(Debug, Parser)]
#[command(name = "decompilator", version, about, propagate_version = true)]
struct Cli {
    /// Emit machine-readable JSON output.
    #[arg(long, global = true)]
    json: bool,

    /// Maximum stdout output budget in bytes (default: 32768).
    #[arg(long, global = true, default_value_t = DEFAULT_AGENT_OUTPUT_BYTES)]
    max_bytes: usize,

    /// Subcommand to execute.
    #[command(subcommand)]
    command: Command,
}

/// Top-level CLI subcommands.
#[derive(Debug, Subcommand)]
enum Command {
    /// Classify a file's format, magic headers, and detection coverage.
    Identify(IdentifyArgs),
    /// Unpack a target safely into the SHA-256 cache and emit index pointers.
    Open(OpenArgs),
    /// Run a pure static `decomp-core` inspector on a file or directory (max 64 MiB).
    Inspect(InspectArgs),
    /// Diff two directories, two files, or two JSON `SymbolEntry` arrays.
    Diff(DiffArgs),
    /// Query a native binary via the persistent headless Ghidra bridge.
    Native(NativeArgs),
    /// Check availability of external static analysis tools (Ghidra, Java, etc.).
    Doctor,
}

/// Arguments for `decompilator identify`.
#[derive(Debug, Args)]
struct IdentifyArgs {
    /// Target file path to identify.
    path: PathBuf,
}

/// Arguments for `decompilator open`.
#[derive(Debug, Args)]
struct OpenArgs {
    /// Target file path to unpack.
    path: PathBuf,
    /// Recursively unpack nested archive/container layers.
    #[arg(long)]
    deep: bool,
    /// Optional cache root directory override.
    #[arg(long)]
    cache_dir: Option<PathBuf>,
    /// Maximum recursive layer depth (defaults to `ExtractionLimits::default().max_depth`).
    #[arg(long)]
    max_depth: Option<u8>,
    /// Also invoke installed external decompilers/unpackers (JADX, ILSpy, WABT, pycdc, 7-Zip, UPX, etc.) with automatic fallback.
    #[arg(long)]
    external: bool,
    /// Request deobfuscation/renaming where supported by external tools (e.g. JADX `--deobf`).
    #[arg(long)]
    deobf: bool,
}

/// Supported pure static inspectors for `decompilator inspect`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum InspectKind {
    /// PE / ELF / Mach-O binary hardening, signatures, FairPlay, and Go BuildInfo.
    Native,
    /// Safe static AI model scanner (GGUF, safetensors, pickle opcode walk).
    Model,
    /// Electron fuses bitmask inspection.
    Fuses,
    /// Standalone JS executable markers (Bun `--compile`, Deno `compile`, Node SEA).
    Standalone,
    /// SQLite database header inspection.
    Sqlite,
    /// Chrome CRX extension header inspection.
    Crx,
    /// Electron ASAR archive header inspection.
    Asar,
    /// Godot `.pck` container header inspection.
    Pck,
    /// Static JS/Electron IPC, window, preload, and endpoint semantic graph.
    #[value(name = "js-graph")]
    JsGraph,
}

/// Arguments for `decompilator inspect`.
#[derive(Debug, Args)]
struct InspectArgs {
    /// Which pure static inspector to run.
    #[arg(value_enum)]
    kind: InspectKind,
    /// File path (or directory for `js-graph`) to inspect.
    path: PathBuf,
}

/// Arguments for `decompilator diff`.
#[derive(Debug, Args)]
struct DiffArgs {
    /// Left directory, file, or symbol JSON file.
    left: PathBuf,
    /// Right directory, file, or symbol JSON file.
    right: PathBuf,
    /// Interpret both inputs as JSON arrays of `SymbolEntry` and match symbols.
    #[arg(long)]
    symbols: bool,
}

/// Arguments for `decompilator native`.
#[derive(Debug, Args)]
struct NativeArgs {
    /// Path to the Ghidra installation directory (auto-detected via `doctor` if omitted).
    #[arg(long)]
    ghidra_home: Option<PathBuf>,
    /// Path to the Java executable used by Ghidra (auto-detected via `doctor` if omitted).
    #[arg(long)]
    java: Option<PathBuf>,
    /// Path to the directory containing `DecompilatorBridge.java`.
    #[arg(long)]
    scripts_dir: Option<PathBuf>,
    /// Path to the analysed Ghidra project directory (`.gpr` / `.rep`).
    #[arg(long)]
    project_dir: Option<PathBuf>,
    /// Program name inside the Ghidra project to query.
    #[arg(long)]
    program: String,
    /// Decompiler timeout in seconds for `dossier` / `decompile`.
    #[arg(long, default_value_t = 60)]
    timeout_secs: u32,
    /// Ghidra bridge operation to execute.
    #[command(subcommand)]
    action: NativeAction,
}

/// Operations forwarded to the persistent headless Ghidra bridge.
#[derive(Debug, Subcommand)]
enum NativeAction {
    /// Return program metadata (architecture, format, image base, counts).
    Info,
    /// List discovered functions.
    Functions,
    /// Return composite function dossier (C + asm + xrefs + strings + globals).
    Dossier {
        /// Function name or hex address.
        target: String,
    },
    /// Decompile a function to pseudo-C.
    Decompile {
        /// Function name or hex address.
        target: String,
    },
    /// List cross-references to and from a symbol or address.
    Xrefs {
        /// Symbol name or hex address.
        target: String,
    },
    /// List defined strings with optional substring filter and pagination.
    Strings {
        /// Optional case-insensitive substring filter.
        #[arg(long)]
        filter: Option<String>,
        /// Zero-based result offset.
        #[arg(long, default_value_t = 0)]
        offset: usize,
        /// Maximum entries to return.
        #[arg(long, default_value_t = 200)]
        limit: usize,
    },
    /// Read raw bytes from a program address.
    #[command(name = "read-bytes")]
    ReadBytes {
        /// Hexadecimal address (with or without `0x`).
        addr: String,
        /// Number of bytes to read.
        len: usize,
    },
    /// Search program memory for a hexadecimal byte pattern (supports `??` wildcards).
    #[command(name = "search-bytes")]
    SearchBytes {
        /// Hex byte pattern (e.g. `4d5a9000` or `"4d 5a ?? 00"`).
        hex: String,
        /// Maximum matches to return.
        #[arg(long, default_value_t = 100)]
        limit: usize,
    },
    /// List memory segments / sections with permissions.
    Segments,
    /// Rename a function or symbol.
    Rename {
        /// Existing symbol name or hex address.
        target: String,
        /// New symbol name.
        new_name: String,
    },
    /// Parse and register C struct/enum/typedef declarations from a header file.
    #[command(name = "define-types")]
    DefineTypes {
        /// Path to a C header file to load into Ghidra's data type manager.
        c_file: PathBuf,
    },
    /// Annotate a function with an updated signature and/or plate comment.
    Annotate {
        /// Function name or hex address.
        target: String,
        /// Optional C function signature.
        #[arg(long)]
        signature: Option<String>,
        /// Optional plate comment text.
        #[arg(long)]
        comment: Option<String>,
    },
    /// Decompile all non-external functions in parallel to C files inside `out_dir`.
    #[command(name = "decompile-all")]
    DecompileAll {
        /// Output directory where `.c` files and `functions.tsv` will be written.
        out_dir: PathBuf,
        /// Number of parallel decompiler workers (clamped to `1..=16`).
        #[arg(long, default_value_t = 4)]
        workers: usize,
    },
}

/// Bounded read result capturing whether the source file exceeded `MAX_INSPECT_BYTES`.
struct BoundedRead {
    bytes: Vec<u8>,
    truncated: bool,
    total_bytes: u64,
}

/// Envelope returned when a bounded static inspection wraps a `decomp-core` report.
#[derive(Debug, Serialize)]
struct InspectEnvelope<T: Serialize> {
    kind: &'static str,
    path: String,
    bytes_inspected: usize,
    total_file_bytes: u64,
    input_truncated: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    limitations: Vec<Limitation>,
    report: T,
}

/// Side-by-side summary when `diff` compares two individual files.
#[derive(Debug, Serialize)]
struct FilePairDiff {
    left_path: String,
    right_path: String,
    left_bytes: u64,
    right_bytes: u64,
    left_sha256: String,
    right_sha256: String,
    identical_bytes: bool,
    left_detection: DetectionReport,
    right_detection: DetectionReport,
    coverage: Coverage,
}

fn main() -> ExitCode {
    install_zero_pii_panic_hook();

    let cli = Cli::parse();
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            let _ = write_stderr_line(&format!("error: {err}"));
            ExitCode::FAILURE
        }
    }
}

/// Installs a panic hook that emits only a static message with zero paths, payloads, or env.
fn install_zero_pii_panic_hook() {
    std::panic::set_hook(Box::new(|_| {
        let mut stderr = io::stderr().lock();
        let _ = stderr.write_all(b"error: unexpected internal failure\n");
    }));
}

fn write_stdout(text: &str) -> io::Result<()> {
    let mut out = io::stdout().lock();
    out.write_all(text.as_bytes())?;
    if !text.ends_with('\n') {
        out.write_all(b"\n")?;
    }
    out.flush()
}

fn write_stderr_line(text: &str) -> io::Result<()> {
    let mut err = io::stderr().lock();
    err.write_all(text.as_bytes())?;
    if !text.ends_with('\n') {
        err.write_all(b"\n")?;
    }
    err.flush()
}

fn run(cli: Cli) -> Result<(), CliError> {
    let output = match cli.command {
        Command::Identify(args) => cmd_identify(args, cli.json)?,
        Command::Open(args) => cmd_open(args, cli.json)?,
        Command::Inspect(args) => cmd_inspect(args, cli.json)?,
        Command::Diff(args) => cmd_diff(args, cli.json)?,
        Command::Native(args) => cmd_native(args, cli.json)?,
        Command::Doctor => cmd_doctor(cli.json)?,
    };

    let bounded = apply_output_budget(&output, cli.max_bytes, cli.json)?;
    write_stdout(&bounded)?;
    Ok(())
}

/// Enforces the `--max-bytes` output budget while preserving valid JSON when `--json` is active.
fn apply_output_budget(raw: &str, max_bytes: usize, as_json: bool) -> Result<String, CliError> {
    if raw.len() <= max_bytes {
        return Ok(raw.to_owned());
    }
    if as_json {
        let preview_budget = max_bytes.saturating_sub(256).min(raw.len());
        let (preview, _) = truncate_utf8_budget(raw, preview_budget);
        let wrapper = json!({
            "truncated": true,
            "original_bytes": raw.len(),
            "max_bytes": max_bytes,
            "notice": "Output exceeded --max-bytes budget; read files directly in cache_dir or increase --max-bytes.",
            "preview": preview,
        });
        return Ok(serde_json::to_string_pretty(&wrapper)?);
    }

    let notice = format!(
        "\n[truncated: {orig} bytes exceeded --max-bytes {max_bytes}; inspect cache_dir directly or raise --max-bytes]",
        orig = raw.len()
    );
    let prefix_budget = max_bytes.saturating_sub(notice.len());
    let (prefix, _) = truncate_utf8_budget(raw, prefix_budget);
    let mut out = String::with_capacity(prefix.len().saturating_add(notice.len()));
    out.push_str(prefix);
    out.push_str(&notice);
    Ok(out)
}

fn cmd_identify(args: IdentifyArgs, as_json: bool) -> Result<String, CliError> {
    let report = identify_path(&args.path).map_err(|e| CliError::new(e.to_string()))?;
    render_serializable("identify", &report, as_json)
}

fn cmd_open(args: OpenArgs, as_json: bool) -> Result<String, CliError> {
    let mut options = OpenOptions::default();
    if args.deep {
        options.deep = true;
    }
    if let Some(cache_dir) = args.cache_dir {
        options.cache_dir = cache_dir;
    }
    if let Some(depth) = args.max_depth {
        options.limits = ExtractionLimits {
            max_depth: depth,
            ..ExtractionLimits::default()
        };
    }

    let outcome: OpenOutcome =
        open_path(&args.path, &options).map_err(|e| CliError::new(e.to_string()))?;

    if args.external {
        let format = outcome
            .detection
            .matches
            .first()
            .map(|m| m.id)
            .unwrap_or(FormatId::Unknown);
        let doctor = run_doctor();
        let runner_opts = RunnerOptions {
            deobfuscate: args.deobf,
            ..RunnerOptions::default()
        };
        let ext_dir = outcome.cache_dir.join("external");
        let external: RunnerOutcome =
            run_with_fallback(format, &args.path, &ext_dir, &doctor, &runner_opts)
                .map_err(CliError::new)?;
        let combined = json!({
            "open": outcome,
            "external": external,
        });
        return render_serializable("open (with external runner)", &combined, as_json);
    }

    render_serializable("open", &outcome, as_json)
}

fn cmd_inspect(args: InspectArgs, as_json: bool) -> Result<String, CliError> {
    if args.kind == InspectKind::JsGraph {
        return cmd_inspect_js_graph(&args.path, as_json);
    }

    let read = read_bounded(&args.path, MAX_INSPECT_BYTES)?;
    let mut limitations = Vec::new();
    if read.truncated {
        limitations.push(Limitation::with_recovery(
            "input_truncated_64mib",
            format!(
                "Only the first {} bytes of {} total bytes were read for in-memory static inspection.",
                read.bytes.len(),
                read.total_bytes
            ),
            "Run `decompilator open <path> --deep --json` for full streaming extraction.",
        ));
    }

    match args.kind {
        InspectKind::Native => {
            let report = inspect_native_bytes(&read.bytes);
            let env = build_inspect_envelope("native", &args.path, &read, limitations, report);
            render_serializable("inspect native", &env, as_json)
        }
        InspectKind::Model => {
            let report = inspect_model_bytes(&read.bytes);
            let env = build_inspect_envelope("model", &args.path, &read, limitations, report);
            render_serializable("inspect model", &env, as_json)
        }
        InspectKind::Fuses => {
            let report = inspect_electron_fuses(&read.bytes);
            let env = build_inspect_envelope("fuses", &args.path, &read, limitations, report);
            render_serializable("inspect fuses", &env, as_json)
        }
        InspectKind::Standalone => {
            let report = detect_standalone_js(&read.bytes);
            let env = build_inspect_envelope("standalone", &args.path, &read, limitations, report);
            render_serializable("inspect standalone", &env, as_json)
        }
        InspectKind::Sqlite => {
            let report = parse_sqlite_header(&read.bytes);
            let env = build_inspect_envelope("sqlite", &args.path, &read, limitations, report);
            render_serializable("inspect sqlite", &env, as_json)
        }
        InspectKind::Crx => {
            let report = parse_crx_header(&read.bytes);
            let env = build_inspect_envelope("crx", &args.path, &read, limitations, report);
            render_serializable("inspect crx", &env, as_json)
        }
        InspectKind::Asar => {
            let report = parse_asar_header(&read.bytes);
            let env = build_inspect_envelope("asar", &args.path, &read, limitations, report);
            render_serializable("inspect asar", &env, as_json)
        }
        InspectKind::Pck => {
            let report = parse_godot_pck(&read.bytes);
            let env = build_inspect_envelope("pck", &args.path, &read, limitations, report);
            render_serializable("inspect pck", &env, as_json)
        }
        InspectKind::JsGraph => Err(CliError::new("unreachable js-graph dispatch")),
    }
}

fn cmd_inspect_js_graph(path: &Path, as_json: bool) -> Result<String, CliError> {
    let mut sources: Vec<(String, String)> = Vec::new();
    let mut bytes_read: u64 = 0;
    let mut truncated = false;

    if path.is_file() {
        let read = read_bounded(path, MAX_INSPECT_BYTES)?;
        truncated = read.truncated;
        bytes_read = u64::try_from(read.bytes.len()).unwrap_or(u64::MAX);
        let label = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("input.js")
            .to_owned();
        let text = String::from_utf8_lossy(&read.bytes).into_owned();
        sources.push((label, text));
    } else if path.is_dir() {
        collect_js_files_bounded(path, path, &mut sources, &mut bytes_read, &mut truncated)?;
    } else {
        return Err(CliError::new(format!(
            "path does not exist or is neither a file nor directory: {}",
            path.display()
        )));
    }

    let source_refs: Vec<(&str, &str)> = sources
        .iter()
        .map(|(name, body)| (name.as_str(), body.as_str()))
        .collect();
    let graph = analyze_js_sources(&source_refs, MAX_JS_GRAPH_FILES);

    if as_json {
        let mut limitations = Vec::new();
        if truncated {
            limitations.push(Limitation::new(
                "js_graph_input_capped",
                "JS source collection hit the 64 MiB or 4096-file safety ceiling.",
            ));
        }
        let payload = json!({
            "kind": "js-graph",
            "path": path.display().to_string(),
            "files_analyzed": sources.len(),
            "bytes_analyzed": bytes_read,
            "input_truncated": truncated,
            "limitations": limitations,
            "graph": graph,
        });
        Ok(serde_json::to_string_pretty(&payload)?)
    } else {
        let mut markdown = render_architecture_markdown(&graph);
        if truncated {
            markdown.push_str(
                "\n> Note: JS source collection hit the 64 MiB / 4096-file static inspection cap.\n",
            );
        }
        Ok(markdown)
    }
}

fn cmd_diff(args: DiffArgs, as_json: bool) -> Result<String, CliError> {
    if args.symbols {
        let left_read = read_bounded(&args.left, MAX_INSPECT_BYTES)?;
        let right_read = read_bounded(&args.right, MAX_INSPECT_BYTES)?;
        if left_read.truncated || right_read.truncated {
            return Err(CliError::new(
                "symbol JSON input exceeded 64 MiB static inspection limit",
            ));
        }
        let left_syms: Vec<SymbolEntry> = serde_json::from_slice(&left_read.bytes)?;
        let right_syms: Vec<SymbolEntry> = serde_json::from_slice(&right_read.bytes)?;
        let diff = match_symbols(&left_syms, &right_syms);
        return render_serializable("diff symbols", &diff, as_json);
    }

    if args.left.is_dir() && args.right.is_dir() {
        let left_tree =
            collect_tree_digests(&args.left).map_err(|e| CliError::new(e.to_string()))?;
        let right_tree =
            collect_tree_digests(&args.right).map_err(|e| CliError::new(e.to_string()))?;
        let diff = diff_file_trees(&left_tree, &right_tree);
        return render_serializable("diff trees", &diff, as_json);
    }

    if args.left.is_file() && args.right.is_file() {
        let (left_sha256, left_bytes) = sha256_file_streaming(&args.left)?;
        let (right_sha256, right_bytes) = sha256_file_streaming(&args.right)?;
        let left_detection = identify_file_or_fallback(&args.left)?;
        let right_detection = identify_file_or_fallback(&args.right)?;
        let report = FilePairDiff {
            left_path: args.left.display().to_string(),
            right_path: args.right.display().to_string(),
            left_bytes,
            right_bytes,
            identical_bytes: left_sha256 == right_sha256 && left_bytes == right_bytes,
            left_sha256,
            right_sha256,
            left_detection,
            right_detection,
            coverage: Coverage::Complete,
        };
        return render_serializable("diff files", &report, as_json);
    }

    Err(CliError::new(
        "diff inputs must both be directories, both be files, or use --symbols with two JSON files",
    ))
}

fn cmd_native(args: NativeArgs, as_json: bool) -> Result<String, CliError> {
    let config = resolve_ghidra_config(
        args.ghidra_home,
        args.java,
        args.scripts_dir,
        args.project_dir,
    )?;

    let mut session = GhidraSession::start(&config, &args.program).map_err(CliError::new)?;

    let (title, response_res) = match args.action {
        NativeAction::Info => ("native info", session.info()),
        NativeAction::Functions => ("native functions", session.list_functions()),
        NativeAction::Dossier { target } => (
            "native dossier",
            session.function_dossier(&target, args.timeout_secs),
        ),
        NativeAction::Decompile { target } => (
            "native decompile",
            session.decompile_function(&target, args.timeout_secs),
        ),
        NativeAction::Xrefs { target } => ("native xrefs", session.xrefs(&target)),
        NativeAction::Strings {
            filter,
            offset,
            limit,
        } => (
            "native strings",
            session.list_strings(offset, limit, filter.as_deref().unwrap_or("")),
        ),
        NativeAction::ReadBytes { addr, len } => {
            ("native read-bytes", session.read_bytes(&addr, len))
        }
        NativeAction::SearchBytes { hex, limit } => {
            let cleaned = normalize_hex_pattern(&hex)?;
            ("native search-bytes", session.search_bytes(&cleaned, limit))
        }
        NativeAction::Segments => ("native segments", session.list_segments()),
        NativeAction::Rename { target, new_name } => {
            ("native rename", session.rename_function(&target, &new_name))
        }
        NativeAction::DefineTypes { c_file } => {
            let read = read_bounded(&c_file, MAX_INSPECT_BYTES)?;
            if read.truncated {
                let _ = session.quit();
                return Err(CliError::new("C header file exceeded 64 MiB limit"));
            }
            let c_source = match String::from_utf8(read.bytes) {
                Ok(s) => s,
                Err(_) => {
                    let _ = session.quit();
                    return Err(CliError::new(format!(
                        "C header file is not valid UTF-8: {}",
                        c_file.display()
                    )));
                }
            };
            ("native define-types", session.define_types(&c_source))
        }
        NativeAction::Annotate {
            target,
            signature,
            comment,
        } => {
            if signature.is_none() && comment.is_none() {
                let _ = session.quit();
                return Err(CliError::new(
                    "annotate requires at least one of --signature or --comment",
                ));
            }
            (
                "native annotate",
                session.annotate_function(
                    &target,
                    signature.as_deref().unwrap_or(""),
                    comment.as_deref().unwrap_or(""),
                ),
            )
        }
        NativeAction::DecompileAll { out_dir, workers } => (
            "native decompile-all",
            session.decompile_all(&out_dir, workers, args.timeout_secs),
        ),
    };

    let _ = session.quit();
    let response = response_res.map_err(CliError::new)?;
    render_serializable(title, &response, as_json)
}

fn resolve_ghidra_config(
    ghidra_home: Option<PathBuf>,
    java: Option<PathBuf>,
    scripts_dir: Option<PathBuf>,
    project_dir: Option<PathBuf>,
) -> Result<GhidraConfig, CliError> {
    let doctor = if ghidra_home.is_none() || java.is_none() {
        Some(run_doctor())
    } else {
        None
    };

    let resolved_ghidra_home = match ghidra_home {
        Some(path) => path,
        None => {
            let detected = doctor
                .as_ref()
                .and_then(|d| d.tools.iter().find(|t| t.id == "ghidra" && t.found))
                .and_then(|t| t.path.as_deref())
                .map(PathBuf::from)
                .and_then(|launcher| {
                    launcher
                        .parent()
                        .and_then(Path::parent)
                        .map(Path::to_path_buf)
                });
            match detected {
                Some(home) => home,
                None => {
                    return Err(CliError::new(
                        "Ghidra installation not found; pass --ghidra-home <dir> or set GHIDRA_INSTALL_DIR",
                    ));
                }
            }
        }
    };

    let resolved_java = match java {
        Some(path) => path,
        None => doctor
            .as_ref()
            .and_then(|d| d.tools.iter().find(|t| t.id == "java" && t.found))
            .and_then(|t| t.path.as_deref())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("java")),
    };

    let resolved_scripts_dir = scripts_dir.unwrap_or_else(|| PathBuf::from("ghidra"));
    let resolved_project_dir = project_dir.ok_or_else(|| {
        CliError::new("missing --project-dir <dir> pointing to an analysed Ghidra project")
    })?;

    Ok(GhidraConfig {
        ghidra_home: resolved_ghidra_home,
        java_path: resolved_java,
        scripts_dir: resolved_scripts_dir,
        project_dir: resolved_project_dir,
    })
}

fn cmd_doctor(as_json: bool) -> Result<String, CliError> {
    let report = run_doctor();
    render_serializable("doctor", &report, as_json)
}

fn build_inspect_envelope<T: Serialize>(
    kind: &'static str,
    path: &Path,
    read: &BoundedRead,
    limitations: Vec<Limitation>,
    report: T,
) -> InspectEnvelope<T> {
    InspectEnvelope {
        kind,
        path: path.display().to_string(),
        bytes_inspected: read.bytes.len(),
        total_file_bytes: read.total_bytes,
        input_truncated: read.truncated,
        limitations,
        report,
    }
}

/// Identifies a file via `decomp-io`, falling back to bounded pure `detect_bytes` if needed.
fn identify_file_or_fallback(path: &Path) -> Result<DetectionReport, CliError> {
    match identify_path(path) {
        Ok(report) => Ok(report),
        Err(_) => {
            let read = read_bounded(path, 64 * 1024)?;
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("unknown");
            let mut report = detect_bytes(name, &read.bytes, &[], read.total_bytes);
            if report.matches.first().map(|m| m.id) == Some(FormatId::Unknown) && read.truncated {
                report.limitations.push(Limitation::new(
                    "fallback_sample_truncated",
                    "Fallback identification only sampled the first 64 KiB.",
                ));
            }
            Ok(report)
        }
    }
}

/// Reads at most `max_bytes` from `path` without allocating for unbounded file sizes.
fn read_bounded(path: &Path, max_bytes: u64) -> Result<BoundedRead, CliError> {
    let file = File::open(path)?;
    let meta = file.metadata()?;
    let total_bytes = meta.len();

    let cap = usize::try_from(total_bytes.min(max_bytes)).unwrap_or(usize::MAX);
    let mut bytes = Vec::with_capacity(cap.min(1024 * 1024));
    let mut reader = file.take(max_bytes.saturating_add(1));
    reader.read_to_end(&mut bytes)?;

    let max_usize = usize::try_from(max_bytes).unwrap_or(usize::MAX);
    let truncated = if bytes.len() > max_usize {
        bytes.truncate(max_usize);
        true
    } else {
        total_bytes > max_bytes
    };

    Ok(BoundedRead {
        bytes,
        truncated,
        total_bytes,
    })
}

/// Computes the streaming SHA-256 hex digest and total byte count of a file.
fn sha256_file_streaming(path: &Path) -> Result<(String, u64), CliError> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0_u8; HASH_CHUNK_BYTES];
    let mut total: u64 = 0;

    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        let n_u64 = u64::try_from(n).unwrap_or(u64::MAX);
        total = total.saturating_add(n_u64);
    }

    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok((hex, total))
}

/// Recursively collects JS/TS files under `dir` up to the 64 MiB and 4096-file safety ceilings.
fn collect_js_files_bounded(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, String)>,
    bytes_read: &mut u64,
    truncated: &mut bool,
) -> Result<(), CliError> {
    let mut entries: Vec<PathBuf> = Vec::new();
    for entry_res in fs::read_dir(dir)? {
        let entry = entry_res?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        entries.push(entry.path());
    }
    entries.sort();

    for path in entries {
        if out.len() >= MAX_JS_GRAPH_FILES || *bytes_read >= MAX_INSPECT_BYTES {
            *truncated = true;
            return Ok(());
        }
        if path.is_dir() {
            collect_js_files_bounded(root, &path, out, bytes_read, truncated)?;
        } else if path.is_file() && is_js_source_ext(&path) {
            let remaining = MAX_INSPECT_BYTES.saturating_sub(*bytes_read);
            if remaining == 0 {
                *truncated = true;
                return Ok(());
            }
            let read = read_bounded(&path, remaining)?;
            if read.truncated {
                *truncated = true;
            }
            let n = u64::try_from(read.bytes.len()).unwrap_or(u64::MAX);
            *bytes_read = bytes_read.saturating_add(n);
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let text = String::from_utf8_lossy(&read.bytes).into_owned();
            out.push((rel, text));
        }
    }
    Ok(())
}

fn is_js_source_ext(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx"
    )
}

/// Validates and normalizes a hex byte pattern (supporting `??` wildcards) for `search-bytes`.
fn normalize_hex_pattern(raw: &str) -> Result<String, CliError> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_ascii_whitespace() && *c != ':' && *c != '-')
        .collect();
    let cleaned = cleaned
        .strip_prefix("0x")
        .or_else(|| cleaned.strip_prefix("0X"))
        .unwrap_or(&cleaned);
    if cleaned.is_empty() || (cleaned.len() & 1) != 0 {
        return Err(CliError::new(
            "hex byte pattern must contain a non-empty even number of hex digits or `??` wildcards",
        ));
    }
    let bytes = cleaned.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let is_wildcard = pair == b"??";
        let is_hex = pair[0].is_ascii_hexdigit() && pair[1].is_ascii_hexdigit();
        if !is_wildcard && !is_hex {
            return Err(CliError::new(
                "hex byte pattern must consist of hex byte pairs or `??` wildcards",
            ));
        }
    }
    Ok(cleaned.to_ascii_lowercase())
}

/// Renders any `Serialize` report either as pretty JSON or as a compact human-readable summary.
fn render_serializable<T: Serialize>(
    title: &str,
    report: &T,
    as_json: bool,
) -> Result<String, CliError> {
    if as_json {
        return Ok(serde_json::to_string_pretty(report)?);
    }
    let value = serde_json::to_value(report)?;
    let mut out = String::new();
    let _ = writeln!(&mut out, "== {title} ==");
    format_json_summary(&mut out, &value, 0);
    Ok(out)
}

fn format_json_summary(out: &mut String, value: &Value, indent: usize) {
    let pad = " ".repeat(indent);
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                match v {
                    Value::Null => {}
                    Value::Bool(b) => {
                        let _ = writeln!(out, "{pad}{k}: {b}");
                    }
                    Value::Number(n) => {
                        let _ = writeln!(out, "{pad}{k}: {n}");
                    }
                    Value::String(s) => {
                        let _ = writeln!(out, "{pad}{k}: {s}");
                    }
                    Value::Array(items) if items.is_empty() => {
                        let _ = writeln!(out, "{pad}{k}: []");
                    }
                    Value::Array(items) => {
                        let _ = writeln!(out, "{pad}{k}: ({} items)", items.len());
                        for item in items.iter().take(20) {
                            match item {
                                Value::String(s) => {
                                    let _ = writeln!(out, "{pad}  - {s}");
                                }
                                Value::Number(n) => {
                                    let _ = writeln!(out, "{pad}  - {n}");
                                }
                                Value::Bool(b) => {
                                    let _ = writeln!(out, "{pad}  - {b}");
                                }
                                _ => {
                                    let _ = writeln!(out, "{pad}  -");
                                    format_json_summary(out, item, indent.saturating_add(4));
                                }
                            }
                        }
                        if items.len() > 20 {
                            let _ = writeln!(out, "{pad}  ... ({} more)", items.len() - 20);
                        }
                    }
                    Value::Object(nested) if nested.is_empty() => {
                        let _ = writeln!(out, "{pad}{k}: {{}}");
                    }
                    Value::Object(_) => {
                        let _ = writeln!(out, "{pad}{k}:");
                        format_json_summary(out, v, indent.saturating_add(2));
                    }
                }
            }
        }
        Value::Array(items) => {
            for item in items.iter().take(20) {
                format_json_summary(out, item, indent);
            }
        }
        Value::String(s) => {
            let _ = writeln!(out, "{pad}{s}");
        }
        Value::Number(n) => {
            let _ = writeln!(out, "{pad}{n}");
        }
        Value::Bool(b) => {
            let _ = writeln!(out, "{pad}{b}");
        }
        Value::Null => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_core_subcommands() -> Result<(), Box<dyn std::error::Error>> {
        let cli = Cli::try_parse_from(["decompilator", "identify", "sample.bin", "--json"])?;
        assert!(cli.json);
        assert_eq!(cli.max_bytes, DEFAULT_AGENT_OUTPUT_BYTES);
        assert!(matches!(cli.command, Command::Identify(_)));

        let cli = Cli::try_parse_from([
            "decompilator",
            "open",
            "app.asar",
            "--deep",
            "--max-depth",
            "4",
            "--json",
        ])?;
        assert!(cli.json);
        assert!(matches!(
            cli.command,
            Command::Open(OpenArgs {
                deep: true,
                max_depth: Some(4),
                ..
            })
        ));

        let cli = Cli::try_parse_from(["decompilator", "inspect", "js-graph", "unpacked"])?;
        assert!(matches!(
            cli.command,
            Command::Inspect(InspectArgs {
                kind: InspectKind::JsGraph,
                ..
            })
        ));

        let cli = Cli::try_parse_from(["decompilator", "diff", "a.json", "b.json", "--symbols"])?;
        assert!(matches!(
            cli.command,
            Command::Diff(DiffArgs { symbols: true, .. })
        ));

        let cli = Cli::try_parse_from([
            "decompilator",
            "native",
            "--program",
            "target.exe",
            "dossier",
            "main",
            "--json",
        ])?;
        assert!(cli.json);
        assert!(matches!(cli.command, Command::Native(_)));

        let cli = Cli::try_parse_from(["decompilator", "doctor"])?;
        assert!(matches!(cli.command, Command::Doctor));
        Ok(())
    }

    #[test]
    fn budget_truncation_keeps_json_valid() -> Result<(), Box<dyn std::error::Error>> {
        let oversized = serde_json::to_string(&json!({
            "blob": "x".repeat(2048),
        }))?;
        let out = apply_output_budget(&oversized, 512, true)?;
        let parsed: Value = serde_json::from_str(&out)?;
        assert_eq!(parsed.get("truncated").and_then(Value::as_bool), Some(true));
        Ok(())
    }

    #[test]
    fn budget_truncation_marks_plain_text() -> Result<(), Box<dyn std::error::Error>> {
        let raw = "a".repeat(1024);
        let out = apply_output_budget(&raw, 256, false)?;
        assert!(out.contains("truncated"));
        assert!(out.len() <= 256);
        Ok(())
    }

    #[test]
    fn normalizes_and_rejects_hex_patterns() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(normalize_hex_pattern("0x4D 5a:??-00")?, "4d5a??00");
        assert!(normalize_hex_pattern("4d5").is_err());
        assert!(normalize_hex_pattern("4?").is_err());
        assert!(normalize_hex_pattern("zzzz").is_err());
        assert!(normalize_hex_pattern("").is_err());
        Ok(())
    }
}
