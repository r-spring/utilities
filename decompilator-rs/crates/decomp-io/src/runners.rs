//! Safe, no-shell, timeout-bounded external decompiler and unpacker runners.
//!
//! Spawns optional external tools directly via [`std::process::Command`] argument
//! arrays (`stdin(Stdio::null())`, `stdout(Stdio::null())`, `stderr(Stdio::null())`)
//! so untrusted filenames can never trigger shell interpretation and noisy tools
//! cannot deadlock on full pipes. Enforces wall-clock timeouts via a bounded
//! `try_wait()` poll loop, preserves partial output honestly with
//! [`Coverage::Partial`] and explicit [`Limitation`] records when a tool writes
//! files before exiting non-zero or timing out, and walks priority-ordered
//! fallback chains resolved through [`DoctorReport`].

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use decomp_core::budget::DEFAULT_MAX_TOTAL_BYTES;
use decomp_core::coverage::{Coverage, Limitation};
use decomp_core::detect::FormatId;
use serde::{Deserialize, Serialize};

use crate::tools::DoctorReport;

/// Default hard wall-clock timeout per external tool invocation (5 minutes).
pub const DEFAULT_RUNNER_TIMEOUT_SECS: u64 = 300;

/// Poll interval used while waiting for an external child process to exit.
const POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Supported external decompiler and unpacker runner identifiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalToolId {
    /// JADX Android/Java decompiler (standard mode).
    Jadx,
    /// JADX Android/Java decompiler with deobfuscation enabled.
    JadxDeobf,
    /// Vineflower modern Java bytecode decompiler.
    Vineflower,
    /// CFR Java bytecode decompiler.
    Cfr,
    /// ILSpy CLI (`ilspycmd`) .NET assembly decompiler.
    IlSpy,
    /// WABT `wasm-decompile` C-like WebAssembly decompiler.
    WasmDecompile,
    /// WABT `wasm2wat` WebAssembly text disassembler.
    Wasm2Wat,
    /// Decompyle++ (`pycdc`) Python bytecode decompiler.
    Pycdc,
    /// Decompyle++ (`pycdas`) Python bytecode disassembler.
    Pycdas,
    /// 7-Zip universal archive and installer unpacker.
    SevenZip,
    /// `innounp` Inno Setup installer unpacker.
    InnoUnp,
    /// `innoextract` Inno Setup installer unpacker.
    InnoExtract,
    /// `lessmsi` Windows Installer (MSI) extractor.
    LessMsi,
    /// UPX executable unpacker (`upx -d`).
    Upx,
}

/// Declarative specification for a single external tool handler in a fallback chain.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandlerSpec {
    /// Stable handler identifier recorded in [`AttemptRecord`] and [`RunnerOutcome`].
    pub id: &'static str,
    /// External tool variant and invocation mode.
    pub tool: ExternalToolId,
    /// Human-readable display name for reports and logs.
    pub display_name: &'static str,
    /// Matching [`crate::tools::ToolCheck::id`] looked up in [`DoctorReport`].
    pub doctor_tool_id: &'static str,
    /// Fallback priority rank (lower values are attempted first).
    pub priority: u8,
}

/// Execution limits and mode toggles for external tool runners.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunnerOptions {
    /// Hard wall-clock timeout in seconds before the child process is terminated.
    pub timeout_secs: u64,
    /// Maximum expected cumulative output bytes inside `out_dir` before flagging
    /// a budget limitation.
    pub max_output_bytes: u64,
    /// Whether to request deobfuscation flags on tools that support them (e.g. JADX).
    pub deobfuscate: bool,
}

impl Default for RunnerOptions {
    fn default() -> Self {
        Self {
            timeout_secs: DEFAULT_RUNNER_TIMEOUT_SECS,
            max_output_bytes: DEFAULT_MAX_TOTAL_BYTES,
            deobfuscate: false,
        }
    }
}

/// Execution audit record for a single handler evaluated during a run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttemptRecord {
    /// Stable [`HandlerSpec::id`] that was evaluated or executed.
    pub handler_id: String,
    /// Outcome status label (`"succeeded"`, `"partial"`, `"failed"`, `"timed_out"`,
    /// or `"skipped"`).
    pub status: String,
    /// Process exit code, when the tool was spawned and exited normally.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// Number of regular files present in the handler's output directory after the attempt.
    pub files_written: u64,
    /// Optional diagnostic explanation or skip reason.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Structured result returned by [`run_external_handler`] and [`run_with_fallback`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunnerOutcome {
    /// Stable [`HandlerSpec::id`] of the winning handler, or `"none"` when none succeeded.
    pub handler_id: String,
    /// Directory containing the handler's extracted or decompiled output.
    pub output_dir: PathBuf,
    /// Number of regular files written inside `output_dir`.
    pub files_written: u64,
    /// Cumulative byte size of regular files inside `output_dir`.
    pub bytes_written: u64,
    /// Process exit code of the winning/final handler, if it exited normally.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// Honest coverage status (`Complete`, `Partial`, or `Unavailable`).
    pub coverage: Coverage,
    /// Explicit limitations accumulated during execution or fallback resolution.
    pub limitations: Vec<Limitation>,
    /// Chronological list of all handler attempts evaluated for this run.
    pub attempts: Vec<AttemptRecord>,
}

const APK_HANDLERS: &[HandlerSpec] = &[
    HandlerSpec {
        id: "jadx",
        tool: ExternalToolId::Jadx,
        display_name: "JADX",
        doctor_tool_id: "jadx",
        priority: 10,
    },
    HandlerSpec {
        id: "jadx_deobf",
        tool: ExternalToolId::JadxDeobf,
        display_name: "JADX (Deobfuscate)",
        doctor_tool_id: "jadx",
        priority: 20,
    },
];

const JAVA_HANDLERS: &[HandlerSpec] = &[
    HandlerSpec {
        id: "vineflower",
        tool: ExternalToolId::Vineflower,
        display_name: "Vineflower",
        doctor_tool_id: "vineflower",
        priority: 10,
    },
    HandlerSpec {
        id: "cfr",
        tool: ExternalToolId::Cfr,
        display_name: "CFR",
        doctor_tool_id: "cfr",
        priority: 20,
    },
    HandlerSpec {
        id: "jadx",
        tool: ExternalToolId::Jadx,
        display_name: "JADX",
        doctor_tool_id: "jadx",
        priority: 30,
    },
];

const DOTNET_HANDLERS: &[HandlerSpec] = &[HandlerSpec {
    id: "ilspy",
    tool: ExternalToolId::IlSpy,
    display_name: "ILSpy CLI",
    doctor_tool_id: "ilspycmd",
    priority: 10,
}];

const WASM_HANDLERS: &[HandlerSpec] = &[
    HandlerSpec {
        id: "wasm_decompile",
        tool: ExternalToolId::WasmDecompile,
        display_name: "WABT wasm-decompile",
        doctor_tool_id: "wasm-decompile",
        priority: 10,
    },
    HandlerSpec {
        id: "wasm2wat",
        tool: ExternalToolId::Wasm2Wat,
        display_name: "WABT wasm2wat",
        doctor_tool_id: "wasm2wat",
        priority: 20,
    },
];

const PYTHON_HANDLERS: &[HandlerSpec] = &[
    HandlerSpec {
        id: "pycdc",
        tool: ExternalToolId::Pycdc,
        display_name: "Decompyle++ (pycdc)",
        doctor_tool_id: "pycdc",
        priority: 10,
    },
    HandlerSpec {
        id: "pycdas",
        tool: ExternalToolId::Pycdas,
        display_name: "Decompyle++ Disassembler (pycdas)",
        doctor_tool_id: "pycdas",
        priority: 20,
    },
];

const ARCHIVE_HANDLERS: &[HandlerSpec] = &[HandlerSpec {
    id: "7z",
    tool: ExternalToolId::SevenZip,
    display_name: "7-Zip",
    doctor_tool_id: "7z",
    priority: 10,
}];

const PE_HANDLERS: &[HandlerSpec] = &[
    HandlerSpec {
        id: "upx",
        tool: ExternalToolId::Upx,
        display_name: "UPX",
        doctor_tool_id: "upx",
        priority: 10,
    },
    HandlerSpec {
        id: "7z",
        tool: ExternalToolId::SevenZip,
        display_name: "7-Zip",
        doctor_tool_id: "7z",
        priority: 20,
    },
    HandlerSpec {
        id: "innounp",
        tool: ExternalToolId::InnoUnp,
        display_name: "Inno Setup Unpacker (innounp)",
        doctor_tool_id: "innounp",
        priority: 30,
    },
    HandlerSpec {
        id: "innoextract",
        tool: ExternalToolId::InnoExtract,
        display_name: "innoextract",
        doctor_tool_id: "innoextract",
        priority: 40,
    },
    HandlerSpec {
        id: "lessmsi",
        tool: ExternalToolId::LessMsi,
        display_name: "lessmsi",
        doctor_tool_id: "lessmsi",
        priority: 50,
    },
];

const NATIVE_UPX_HANDLERS: &[HandlerSpec] = &[HandlerSpec {
    id: "upx",
    tool: ExternalToolId::Upx,
    display_name: "UPX",
    doctor_tool_id: "upx",
    priority: 10,
}];

/// Returns the priority-ordered external handler fallback chain for `format`.
///
/// Formats handled purely in-process or without external runner definitions
/// return an empty slice.
#[must_use]
pub fn handlers_for_format(format: FormatId) -> &'static [HandlerSpec] {
    match format {
        FormatId::Apk => APK_HANDLERS,
        FormatId::Jar | FormatId::JavaClass => JAVA_HANDLERS,
        FormatId::DotNet => DOTNET_HANDLERS,
        FormatId::Wasm => WASM_HANDLERS,
        FormatId::Pyc | FormatId::PyInstaller => PYTHON_HANDLERS,
        FormatId::SevenZip
        | FormatId::Tar
        | FormatId::Gzip
        | FormatId::Xz
        | FormatId::Zstd
        | FormatId::Zip => ARCHIVE_HANDLERS,
        FormatId::Pe => PE_HANDLERS,
        FormatId::Elf | FormatId::MachO | FormatId::MachOUniversal => NATIVE_UPX_HANDLERS,
        FormatId::Crx
        | FormatId::Asar
        | FormatId::Lua
        | FormatId::LuaJit
        | FormatId::Swf
        | FormatId::AutoIt
        | FormatId::Hermes
        | FormatId::UnityFs
        | FormatId::GodotPck
        | FormatId::QtRcc
        | FormatId::Sqlite
        | FormatId::Gguf
        | FormatId::Safetensors
        | FormatId::Pickle
        | FormatId::BunStandalone
        | FormatId::DenoStandalone
        | FormatId::NodeSea
        | FormatId::JavaScript
        | FormatId::SourceMap
        | FormatId::Unknown => &[],
    }
}

/// Builds a pure OS argument array for `spec` without invoking any shell.
///
/// All paths are passed directly as [`OsString`] elements (or appended to
/// single-token switch prefixes such as `-o` for `7z` and `-d` for `innounp`),
/// and output files generated by single-file tools are confined inside `out_dir`.
#[must_use]
pub fn build_command_args(
    spec: HandlerSpec,
    input_file: &Path,
    out_dir: &Path,
    opts: &RunnerOptions,
) -> Vec<OsString> {
    match spec.tool {
        ExternalToolId::Jadx => {
            let mut args = vec![OsString::from("-d"), out_dir.as_os_str().to_os_string()];
            if opts.deobfuscate {
                args.push(OsString::from("--deobf"));
            }
            args.push(input_file.as_os_str().to_os_string());
            args
        }
        ExternalToolId::JadxDeobf => vec![
            OsString::from("-d"),
            out_dir.as_os_str().to_os_string(),
            OsString::from("--deobf"),
            OsString::from("--show-bad-code"),
            input_file.as_os_str().to_os_string(),
        ],
        ExternalToolId::Vineflower => vec![
            input_file.as_os_str().to_os_string(),
            out_dir.as_os_str().to_os_string(),
        ],
        ExternalToolId::Cfr => vec![
            input_file.as_os_str().to_os_string(),
            OsString::from("--outputdir"),
            out_dir.as_os_str().to_os_string(),
        ],
        ExternalToolId::IlSpy => vec![
            OsString::from("-p"),
            OsString::from("-o"),
            out_dir.as_os_str().to_os_string(),
            input_file.as_os_str().to_os_string(),
        ],
        ExternalToolId::WasmDecompile => {
            let stem = safe_output_stem(input_file, "module");
            let dest = out_dir.join(format!("{stem}.dcmp"));
            vec![
                input_file.as_os_str().to_os_string(),
                OsString::from("-o"),
                dest.into_os_string(),
            ]
        }
        ExternalToolId::Wasm2Wat => {
            let stem = safe_output_stem(input_file, "module");
            let dest = out_dir.join(format!("{stem}.wat"));
            vec![
                input_file.as_os_str().to_os_string(),
                OsString::from("-o"),
                dest.into_os_string(),
            ]
        }
        ExternalToolId::Pycdc => {
            let stem = safe_output_stem(input_file, "module");
            let dest = out_dir.join(format!("{stem}.py"));
            vec![
                OsString::from("-o"),
                dest.into_os_string(),
                input_file.as_os_str().to_os_string(),
            ]
        }
        ExternalToolId::Pycdas => {
            let stem = safe_output_stem(input_file, "module");
            let dest = out_dir.join(format!("{stem}.pycdas"));
            vec![
                OsString::from("-o"),
                dest.into_os_string(),
                input_file.as_os_str().to_os_string(),
            ]
        }
        ExternalToolId::SevenZip => vec![
            OsString::from("x"),
            OsString::from("-y"),
            OsString::from("-bd"),
            OsString::from("-p"),
            prefixed_path_arg("-o", out_dir),
            OsString::from("--"),
            input_file.as_os_str().to_os_string(),
        ],
        ExternalToolId::InnoUnp => vec![
            OsString::from("-x"),
            OsString::from("-y"),
            prefixed_path_arg("-d", out_dir),
            input_file.as_os_str().to_os_string(),
        ],
        ExternalToolId::InnoExtract => vec![
            OsString::from("--extract"),
            OsString::from("--silent"),
            OsString::from("--output-dir"),
            out_dir.as_os_str().to_os_string(),
            OsString::from("--"),
            input_file.as_os_str().to_os_string(),
        ],
        ExternalToolId::LessMsi => vec![
            OsString::from("x"),
            input_file.as_os_str().to_os_string(),
            out_dir.as_os_str().to_os_string(),
        ],
        ExternalToolId::Upx => {
            let file_name = safe_output_filename(input_file, "unpacked.bin");
            let dest = out_dir.join(file_name);
            vec![
                OsString::from("-d"),
                OsString::from("-o"),
                dest.into_os_string(),
                OsString::from("--"),
                input_file.as_os_str().to_os_string(),
            ]
        }
    }
}

/// Spawns `executable` directly (without a shell) with a bounded wall-clock timeout
/// and inspects files written into `out_dir`.
///
/// If the tool exits non-zero or times out after writing at least one file inside
/// `out_dir`, the partial output is preserved and returned with [`Coverage::Partial`]
/// and an explicit [`Limitation`].
pub fn run_external_handler(
    spec: HandlerSpec,
    executable: &Path,
    input_file: &Path,
    out_dir: &Path,
    opts: &RunnerOptions,
) -> Result<RunnerOutcome, String> {
    if !input_file.is_file() {
        return Err(format!(
            "input file does not exist: {}",
            input_file.display()
        ));
    }

    fs::create_dir_all(out_dir).map_err(|e| {
        format!(
            "failed to create output directory {}: {e}",
            out_dir.display()
        )
    })?;

    let args = build_command_args(spec, input_file, out_dir, opts);
    let mut child = Command::new(executable)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            format!(
                "failed to spawn handler `{}` ({}): {e}",
                spec.id,
                executable.display()
            )
        })?;

    let timeout = Duration::from_secs(opts.timeout_secs);
    let start = Instant::now();
    let mut timed_out = false;

    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                let elapsed = start.elapsed();
                if elapsed >= timeout {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                let remaining = timeout.saturating_sub(elapsed);
                thread::sleep(POLL_INTERVAL.min(remaining));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("failed waiting for handler `{}`: {e}", spec.id));
            }
        }
    };

    let (files_written, bytes_written) = count_dir_files_and_bytes(out_dir)?;
    let exit_code = exit_status.and_then(|s| s.code());
    let exited_ok = exit_status.is_some_and(|s| s.success());

    let mut limitations = Vec::new();
    let (mut coverage, status, reason) = if timed_out {
        let msg = format!(
            "Handler `{}` exceeded timeout of {}s and was terminated (wrote {} file(s)).",
            spec.id, opts.timeout_secs, files_written
        );
        limitations.push(Limitation::with_recovery(
            "runner_timeout",
            msg.clone(),
            "Increase RunnerOptions::timeout_secs or inspect any partial output.",
        ));
        let cov = if files_written > 0 {
            Coverage::Partial
        } else {
            Coverage::Unavailable
        };
        (cov, "timed_out".to_string(), Some(msg))
    } else if exited_ok {
        if files_written > 0 {
            (Coverage::Complete, "succeeded".to_string(), None)
        } else {
            let msg = format!(
                "Handler `{}` exited cleanly but wrote 0 files to {}.",
                spec.id,
                out_dir.display()
            );
            limitations.push(Limitation::new("runner_no_output", msg.clone()));
            (Coverage::Unavailable, "failed".to_string(), Some(msg))
        }
    } else {
        let code_desc = match exit_code {
            Some(c) => format!("exit code {c}"),
            None => "signal termination".to_string(),
        };
        if files_written > 0 {
            let msg = format!(
                "Handler `{}` failed with {code_desc} after writing {files_written} file(s); keeping partial output.",
                spec.id
            );
            limitations.push(Limitation::with_recovery(
                "runner_nonzero_exit_partial",
                msg.clone(),
                "Review partial output or try an alternative handler in the fallback chain.",
            ));
            (Coverage::Partial, "partial".to_string(), Some(msg))
        } else {
            let msg = format!(
                "Handler `{}` failed with {code_desc} and wrote 0 files.",
                spec.id
            );
            limitations.push(Limitation::new("runner_failed", msg.clone()));
            (Coverage::Unavailable, "failed".to_string(), Some(msg))
        }
    };

    if bytes_written > opts.max_output_bytes {
        limitations.push(Limitation::with_recovery(
            "output_byte_budget_exceeded",
            format!(
                "Handler `{}` wrote {bytes_written} bytes, exceeding max_output_bytes ({}).",
                spec.id, opts.max_output_bytes
            ),
            "Inspect output size before feeding extracted files to downstream scanners or raise max_output_bytes.",
        ));
        if coverage == Coverage::Complete {
            coverage = Coverage::Partial;
        }
    }

    let attempt = AttemptRecord {
        handler_id: spec.id.to_string(),
        status,
        exit_code,
        files_written,
        reason,
    };

    Ok(RunnerOutcome {
        handler_id: spec.id.to_string(),
        output_dir: out_dir.to_path_buf(),
        files_written,
        bytes_written,
        exit_code,
        coverage,
        limitations,
        attempts: vec![attempt],
    })
}

/// Runs the priority-ordered fallback chain for `format`, resolving tool paths via
/// `doctor`, skipping unavailable tools with recorded [`AttemptRecord`] entries,
/// and falling back on failure while preserving the best partial output if none
/// completes cleanly.
pub fn run_with_fallback(
    format: FormatId,
    input_file: &Path,
    out_dir: &Path,
    doctor: &DoctorReport,
    opts: &RunnerOptions,
) -> Result<RunnerOutcome, String> {
    let handlers = handlers_for_format(format);
    if handlers.is_empty() {
        return Ok(RunnerOutcome {
            handler_id: "none".to_string(),
            output_dir: out_dir.to_path_buf(),
            files_written: 0,
            bytes_written: 0,
            exit_code: None,
            coverage: Coverage::Unavailable,
            limitations: vec![Limitation::new(
                "no_external_handlers",
                format!("No external tool handlers are registered for format `{format:?}`."),
            )],
            attempts: Vec::new(),
        });
    }

    let mut attempts: Vec<AttemptRecord> = Vec::with_capacity(handlers.len());
    let mut best_partial: Option<RunnerOutcome> = None;
    let mut last_exit_code: Option<i32> = None;
    let mut missing_tool_ids: Vec<&'static str> = Vec::new();
    let mut verified_input_exists = false;

    for spec in handlers {
        let executable = match resolve_tool_executable(doctor, spec.doctor_tool_id) {
            Ok(path) => path,
            Err(reason) => {
                if !missing_tool_ids.contains(&spec.doctor_tool_id) {
                    missing_tool_ids.push(spec.doctor_tool_id);
                }
                attempts.push(AttemptRecord {
                    handler_id: spec.id.to_string(),
                    status: "skipped".to_string(),
                    exit_code: None,
                    files_written: 0,
                    reason: Some(reason),
                });
                continue;
            }
        };

        if !verified_input_exists {
            if !input_file.is_file() {
                return Err(format!(
                    "input file does not exist: {}",
                    input_file.display()
                ));
            }
            verified_input_exists = true;
        }

        let handler_out_dir = out_dir.join(spec.id);
        match run_external_handler(*spec, &executable, input_file, &handler_out_dir, opts) {
            Ok(mut outcome) => {
                last_exit_code = outcome.exit_code;
                attempts.extend(outcome.attempts.drain(..));

                let clean_success = outcome.coverage == Coverage::Complete
                    || (outcome.exit_code == Some(0) && outcome.files_written > 0);
                if clean_success {
                    outcome.attempts = attempts;
                    return Ok(outcome);
                }

                if outcome.files_written > 0 {
                    let replace = match &best_partial {
                        None => true,
                        Some(prev) => outcome.files_written > prev.files_written,
                    };
                    if replace {
                        best_partial = Some(outcome);
                    }
                } else {
                    let _ = fs::remove_dir(&handler_out_dir);
                }
            }
            Err(err) => {
                attempts.push(AttemptRecord {
                    handler_id: spec.id.to_string(),
                    status: "failed".to_string(),
                    exit_code: None,
                    files_written: 0,
                    reason: Some(err),
                });
                let _ = fs::remove_dir(&handler_out_dir);
            }
        }
    }

    if let Some(mut partial) = best_partial {
        partial.attempts = attempts;
        return Ok(partial);
    }

    let mut limitations = Vec::new();
    if !missing_tool_ids.is_empty() && attempts.iter().all(|a| a.status == "skipped") {
        let missing_list = missing_tool_ids.join(", ");
        limitations.push(Limitation::with_recovery(
            "external_tools_unavailable",
            format!("All external handlers for `{format:?}` were unavailable ({missing_list})."),
            format!("Install one of [{missing_list}] and re-run `decompilator doctor`."),
        ));
    } else {
        limitations.push(Limitation::with_recovery(
            "all_handlers_failed",
            format!(
                "All {} external handler attempt(s) for `{format:?}` failed or produced no output.",
                attempts.len()
            ),
            "Inspect `attempts` for per-tool reasons or install an alternative decompiler/unpacker.",
        ));
    }

    Ok(RunnerOutcome {
        handler_id: "none".to_string(),
        output_dir: out_dir.to_path_buf(),
        files_written: 0,
        bytes_written: 0,
        exit_code: last_exit_code,
        coverage: Coverage::Unavailable,
        limitations,
        attempts,
    })
}

fn resolve_tool_executable(doctor: &DoctorReport, doctor_tool_id: &str) -> Result<PathBuf, String> {
    let Some(check) = doctor.tools.iter().find(|t| t.id == doctor_tool_id) else {
        return Err(format!(
            "tool `{doctor_tool_id}` not present in doctor report"
        ));
    };
    if !check.found {
        let note = check
            .notes
            .as_deref()
            .unwrap_or("not found on this workstation");
        return Err(format!("tool `{doctor_tool_id}` unavailable: {note}"));
    }
    match check.path.as_deref() {
        Some(path) if !path.is_empty() => Ok(PathBuf::from(path)),
        _ => Err(format!(
            "tool `{doctor_tool_id}` marked found without an executable path"
        )),
    }
}

fn prefixed_path_arg(prefix: &str, path: &Path) -> OsString {
    let mut arg = OsString::from(prefix);
    arg.push(path.as_os_str());
    arg
}

fn safe_output_stem(input_file: &Path, fallback: &str) -> String {
    let raw = input_file
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    sanitize_single_component(raw, fallback)
}

fn safe_output_filename(input_file: &Path, fallback: &str) -> String {
    let raw = input_file
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    sanitize_single_component(raw, fallback)
}

fn sanitize_single_component(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_start_matches(['.', '-']);
    if trimmed.is_empty() || trimmed.contains("..") {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn count_dir_files_and_bytes(root: &Path) -> Result<(u64, u64), String> {
    if !root.is_dir() {
        return Ok((0, 0));
    }
    let mut stack = vec![root.to_path_buf()];
    let mut files: u64 = 0;
    let mut bytes: u64 = 0;

    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir)
            .map_err(|e| format!("failed to read output directory {}: {e}", dir.display()))?;
        for entry_res in entries {
            let entry = entry_res
                .map_err(|e| format!("failed to read directory entry in {}: {e}", dir.display()))?;
            let file_type = entry.file_type().map_err(|e| {
                format!(
                    "failed to inspect file type of {}: {e}",
                    entry.path().display()
                )
            })?;
            if file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            if file_type.is_dir() {
                stack.push(path);
            } else if file_type.is_file() {
                let meta = entry
                    .metadata()
                    .map_err(|e| format!("failed to stat output file {}: {e}", path.display()))?;
                files = files.saturating_add(1);
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }

    Ok((files, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::ToolCheck;

    fn sample_doctor(tools: Vec<ToolCheck>) -> DoctorReport {
        DoctorReport {
            os: "linux".to_string(),
            arch: "x86_64".to_string(),
            tools,
        }
    }

    fn all_tool_specs() -> Vec<HandlerSpec> {
        vec![
            HandlerSpec {
                id: "jadx",
                tool: ExternalToolId::Jadx,
                display_name: "JADX",
                doctor_tool_id: "jadx",
                priority: 10,
            },
            HandlerSpec {
                id: "jadx_deobf",
                tool: ExternalToolId::JadxDeobf,
                display_name: "JADX (Deobfuscate)",
                doctor_tool_id: "jadx",
                priority: 20,
            },
            HandlerSpec {
                id: "vineflower",
                tool: ExternalToolId::Vineflower,
                display_name: "Vineflower",
                doctor_tool_id: "vineflower",
                priority: 10,
            },
            HandlerSpec {
                id: "cfr",
                tool: ExternalToolId::Cfr,
                display_name: "CFR",
                doctor_tool_id: "cfr",
                priority: 20,
            },
            HandlerSpec {
                id: "ilspy",
                tool: ExternalToolId::IlSpy,
                display_name: "ILSpy CLI",
                doctor_tool_id: "ilspycmd",
                priority: 10,
            },
            HandlerSpec {
                id: "wasm_decompile",
                tool: ExternalToolId::WasmDecompile,
                display_name: "WABT wasm-decompile",
                doctor_tool_id: "wasm-decompile",
                priority: 10,
            },
            HandlerSpec {
                id: "wasm2wat",
                tool: ExternalToolId::Wasm2Wat,
                display_name: "WABT wasm2wat",
                doctor_tool_id: "wasm2wat",
                priority: 20,
            },
            HandlerSpec {
                id: "pycdc",
                tool: ExternalToolId::Pycdc,
                display_name: "Decompyle++ (pycdc)",
                doctor_tool_id: "pycdc",
                priority: 10,
            },
            HandlerSpec {
                id: "pycdas",
                tool: ExternalToolId::Pycdas,
                display_name: "Decompyle++ Disassembler (pycdas)",
                doctor_tool_id: "pycdas",
                priority: 20,
            },
            HandlerSpec {
                id: "7z",
                tool: ExternalToolId::SevenZip,
                display_name: "7-Zip",
                doctor_tool_id: "7z",
                priority: 10,
            },
            HandlerSpec {
                id: "innounp",
                tool: ExternalToolId::InnoUnp,
                display_name: "Inno Setup Unpacker (innounp)",
                doctor_tool_id: "innounp",
                priority: 30,
            },
            HandlerSpec {
                id: "innoextract",
                tool: ExternalToolId::InnoExtract,
                display_name: "innoextract",
                doctor_tool_id: "innoextract",
                priority: 40,
            },
            HandlerSpec {
                id: "lessmsi",
                tool: ExternalToolId::LessMsi,
                display_name: "lessmsi",
                doctor_tool_id: "lessmsi",
                priority: 50,
            },
            HandlerSpec {
                id: "upx",
                tool: ExternalToolId::Upx,
                display_name: "UPX",
                doctor_tool_id: "upx",
                priority: 10,
            },
        ]
    }

    #[test]
    fn runner_options_default_matches_contract() {
        let opts = RunnerOptions::default();
        assert_eq!(opts.timeout_secs, 300);
        assert_eq!(opts.max_output_bytes, DEFAULT_MAX_TOTAL_BYTES);
        assert!(!opts.deobfuscate);
    }

    #[test]
    fn handlers_for_format_returns_priority_ordered_chains() {
        let apk_tools: Vec<ExternalToolId> = handlers_for_format(FormatId::Apk)
            .iter()
            .map(|h| h.tool)
            .collect();
        assert_eq!(
            apk_tools,
            vec![ExternalToolId::Jadx, ExternalToolId::JadxDeobf]
        );

        let jar_tools: Vec<ExternalToolId> = handlers_for_format(FormatId::Jar)
            .iter()
            .map(|h| h.tool)
            .collect();
        assert_eq!(
            jar_tools,
            vec![
                ExternalToolId::Vineflower,
                ExternalToolId::Cfr,
                ExternalToolId::Jadx,
            ]
        );
        assert_eq!(
            handlers_for_format(FormatId::JavaClass),
            handlers_for_format(FormatId::Jar)
        );

        assert_eq!(
            handlers_for_format(FormatId::DotNet)
                .iter()
                .map(|h| h.tool)
                .collect::<Vec<_>>(),
            vec![ExternalToolId::IlSpy]
        );
        assert_eq!(
            handlers_for_format(FormatId::Wasm)
                .iter()
                .map(|h| h.tool)
                .collect::<Vec<_>>(),
            vec![ExternalToolId::WasmDecompile, ExternalToolId::Wasm2Wat]
        );
        assert_eq!(
            handlers_for_format(FormatId::Pyc)
                .iter()
                .map(|h| h.tool)
                .collect::<Vec<_>>(),
            vec![ExternalToolId::Pycdc, ExternalToolId::Pycdas]
        );
        assert_eq!(
            handlers_for_format(FormatId::PyInstaller),
            handlers_for_format(FormatId::Pyc)
        );

        for archive_fmt in [
            FormatId::SevenZip,
            FormatId::Tar,
            FormatId::Gzip,
            FormatId::Xz,
            FormatId::Zstd,
            FormatId::Zip,
        ] {
            let tools: Vec<ExternalToolId> = handlers_for_format(archive_fmt)
                .iter()
                .map(|h| h.tool)
                .collect();
            assert_eq!(tools, vec![ExternalToolId::SevenZip]);
        }

        let pe_tools: Vec<ExternalToolId> = handlers_for_format(FormatId::Pe)
            .iter()
            .map(|h| h.tool)
            .collect();
        assert_eq!(
            pe_tools,
            vec![
                ExternalToolId::Upx,
                ExternalToolId::SevenZip,
                ExternalToolId::InnoUnp,
                ExternalToolId::InnoExtract,
                ExternalToolId::LessMsi,
            ]
        );

        assert!(handlers_for_format(FormatId::Unknown).is_empty());

        for fmt in [
            FormatId::Apk,
            FormatId::Jar,
            FormatId::DotNet,
            FormatId::Wasm,
            FormatId::Pyc,
            FormatId::SevenZip,
            FormatId::Pe,
        ] {
            let chain = handlers_for_format(fmt);
            assert!(chain.windows(2).all(|w| w[0].priority < w[1].priority));
        }
    }

    #[test]
    fn build_command_args_sets_flags_and_blocks_shell_injection() {
        let hostile_input = Path::new("sample; rm -rf / & $(whoami) `id` 'quote'.apk");
        let hostile_out = Path::new("out dir; calc & echo hi");
        let opts = RunnerOptions::default();

        let forbidden_shells = [
            "sh",
            "bash",
            "cmd",
            "cmd.exe",
            "powershell",
            "pwsh",
            "-c",
            "/c",
        ];
        for spec in all_tool_specs() {
            let args = build_command_args(spec, hostile_input, hostile_out, &opts);
            assert!(!args.is_empty());
            for forbidden in forbidden_shells {
                assert!(
                    !args.iter().any(|a| a == forbidden),
                    "handler `{}` must not invoke shell token `{forbidden}`",
                    spec.id
                );
            }
            assert!(
                args.iter().any(|a| a == hostile_input.as_os_str()),
                "handler `{}` must preserve hostile input path as a single literal arg",
                spec.id
            );
        }

        let jadx = handlers_for_format(FormatId::Apk)[0];
        let jadx_plain = build_command_args(jadx, Path::new("app.apk"), Path::new("out"), &opts);
        assert_eq!(
            jadx_plain,
            vec![
                OsString::from("-d"),
                OsString::from("out"),
                OsString::from("app.apk"),
            ]
        );

        let deobf_opts = RunnerOptions {
            deobfuscate: true,
            ..RunnerOptions::default()
        };
        let jadx_deobf_opt =
            build_command_args(jadx, Path::new("app.apk"), Path::new("out"), &deobf_opts);
        assert!(jadx_deobf_opt.contains(&OsString::from("--deobf")));

        let jadx_deobf_spec = handlers_for_format(FormatId::Apk)[1];
        let jadx_deobf_args = build_command_args(
            jadx_deobf_spec,
            Path::new("app.apk"),
            Path::new("out"),
            &opts,
        );
        assert!(jadx_deobf_args.contains(&OsString::from("--deobf")));
        assert!(jadx_deobf_args.contains(&OsString::from("--show-bad-code")));

        let upx = handlers_for_format(FormatId::Pe)[0];
        let upx_args = build_command_args(upx, Path::new("packed.exe"), Path::new("out"), &opts);
        assert_eq!(upx_args[0], OsString::from("-d"));
        assert_eq!(upx_args[1], OsString::from("-o"));
        assert_eq!(
            upx_args[2],
            Path::new("out").join("packed.exe").into_os_string()
        );
        assert_eq!(upx_args[3], OsString::from("--"));
        assert_eq!(upx_args[4], OsString::from("packed.exe"));

        let seven_zip = handlers_for_format(FormatId::SevenZip)[0];
        let sz_args = build_command_args(seven_zip, Path::new("arc.7z"), Path::new("out"), &opts);
        assert_eq!(
            sz_args,
            vec![
                OsString::from("x"),
                OsString::from("-y"),
                OsString::from("-bd"),
                OsString::from("-p"),
                OsString::from("-oout"),
                OsString::from("--"),
                OsString::from("arc.7z"),
            ]
        );
    }

    #[test]
    fn run_with_fallback_records_skipped_missing_tools() -> Result<(), String> {
        let doctor = sample_doctor(vec![
            ToolCheck {
                id: "jadx".to_string(),
                name: "JADX".to_string(),
                found: false,
                path: None,
                notes: Some("Install jadx or set JADX_HOME.".to_string()),
            },
            ToolCheck {
                id: "7z".to_string(),
                name: "7-Zip".to_string(),
                found: false,
                path: None,
                notes: Some("Not found on PATH.".to_string()),
            },
        ]);

        let out_dir = std::env::temp_dir().join(format!(
            "decomp-io-runners-missing-test-{}",
            std::process::id()
        ));
        let opts = RunnerOptions::default();

        let jar_outcome = run_with_fallback(
            FormatId::Jar,
            Path::new("sample.jar"),
            &out_dir,
            &doctor,
            &opts,
        )?;
        assert_eq!(jar_outcome.handler_id, "none");
        assert_eq!(jar_outcome.coverage, Coverage::Unavailable);
        assert_eq!(jar_outcome.files_written, 0);
        assert_eq!(jar_outcome.bytes_written, 0);
        assert_eq!(jar_outcome.exit_code, None);
        assert_eq!(jar_outcome.attempts.len(), 3);
        assert_eq!(jar_outcome.attempts[0].handler_id, "vineflower");
        assert_eq!(jar_outcome.attempts[1].handler_id, "cfr");
        assert_eq!(jar_outcome.attempts[2].handler_id, "jadx");
        for attempt in &jar_outcome.attempts {
            assert_eq!(attempt.status, "skipped");
            assert_eq!(attempt.exit_code, None);
            assert_eq!(attempt.files_written, 0);
            assert!(attempt.reason.is_some());
        }
        assert!(
            jar_outcome
                .limitations
                .iter()
                .any(|l| l.code == "external_tools_unavailable")
        );

        let pe_outcome = run_with_fallback(
            FormatId::Pe,
            Path::new("installer.exe"),
            &out_dir,
            &doctor,
            &opts,
        )?;
        assert_eq!(pe_outcome.coverage, Coverage::Unavailable);
        assert_eq!(pe_outcome.attempts.len(), 5);
        assert!(pe_outcome.attempts.iter().all(|a| a.status == "skipped"));

        let unknown_outcome = run_with_fallback(
            FormatId::Unknown,
            Path::new("blob.bin"),
            &out_dir,
            &doctor,
            &opts,
        )?;
        assert_eq!(unknown_outcome.coverage, Coverage::Unavailable);
        assert!(unknown_outcome.attempts.is_empty());
        assert!(
            unknown_outcome
                .limitations
                .iter()
                .any(|l| l.code == "no_external_handlers")
        );

        Ok(())
    }

    #[test]
    fn count_dir_files_and_bytes_sums_nested_regular_files() -> Result<(), String> {
        let tmp_dir = std::env::temp_dir().join(format!(
            "decomp-io-runners-count-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(tmp_dir.join("nested")).map_err(|e| e.to_string())?;
        fs::write(tmp_dir.join("a.java"), b"class A {}").map_err(|e| e.to_string())?;
        fs::write(tmp_dir.join("nested").join("b.java"), b"class B { }")
            .map_err(|e| e.to_string())?;

        let (files, bytes) = count_dir_files_and_bytes(&tmp_dir)?;
        let _ = fs::remove_dir_all(&tmp_dir);

        assert_eq!(files, 2);
        assert_eq!(bytes, 21);
        Ok(())
    }
}
