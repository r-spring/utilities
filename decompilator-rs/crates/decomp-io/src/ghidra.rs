//! Persistent headless Ghidra session speaking the `#DCB` Protocol 2 stdin/stdout bridge.
//!
//! Launches `analyzeHeadless` with `DecompilatorBridge.java` on an existing
//! analysed Ghidra project, authenticates every request with a per-session
//! `DECOMPILATOR_BRIDGE_TOKEN` environment variable, opens zero network ports,
//! and tracks idle time for automatic session lifecycle management.

use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

/// Default session idle timeout (15 minutes).
pub const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 900;

static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Configuration required to spawn a persistent headless Ghidra bridge process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GhidraConfig {
    /// Root directory of the Ghidra 11.x/12.x installation (`GHIDRA_INSTALL_DIR`).
    pub ghidra_home: PathBuf,
    /// Path to the `java` executable (used to derive `JAVA_HOME` when needed).
    pub java_path: PathBuf,
    /// Directory containing `DecompilatorBridge.java` and companion scripts.
    pub scripts_dir: PathBuf,
    /// Directory containing the analysed Ghidra project (`.gpr` / `.rep`).
    pub project_dir: PathBuf,
}

/// Active persistent headless Ghidra bridge session.
pub struct GhidraSession {
    child: Child,
    stdin: BufWriter<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    token: String,
    next_id: u64,
    protocol: u32,
    function_count: u64,
    last_activity: Instant,
    idle_timeout: Duration,
}

impl GhidraSession {
    /// Spawns `analyzeHeadless` running `DecompilatorBridge.java` on `program_name`
    /// and waits for the `#DCB-READY` handshake.
    pub fn start(cfg: &GhidraConfig, program_name: &str) -> Result<Self, String> {
        let trimmed_program = program_name.trim();
        if trimmed_program.is_empty() {
            return Err("program_name must not be empty".to_string());
        }
        let launcher = headless_launcher(&cfg.ghidra_home);
        if !launcher.is_file() {
            return Err(format!(
                "Ghidra headless launcher not found at {}",
                launcher.display()
            ));
        }
        if !cfg.scripts_dir.is_dir() {
            return Err(format!(
                "Ghidra scripts directory not found at {}",
                cfg.scripts_dir.display()
            ));
        }
        if !cfg.project_dir.is_dir() {
            return Err(format!(
                "Ghidra project directory not found at {}",
                cfg.project_dir.display()
            ));
        }

        let project_name = detect_project_name(&cfg.project_dir);
        let token = generate_session_token(trimmed_program);

        let mut cmd = Command::new(&launcher);
        cmd.arg(&cfg.project_dir)
            .arg(&project_name)
            .arg("-process")
            .arg(trimmed_program)
            .arg("-noanalysis")
            .arg("-scriptPath")
            .arg(&cfg.scripts_dir)
            .arg("-postScript")
            .arg("DecompilatorBridge.java")
            .env("DECOMPILATOR_BRIDGE_TOKEN", &token)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        if let Some(java_home) = derive_java_home(&cfg.java_path) {
            cmd.env("JAVA_HOME", java_home);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn Ghidra analyzeHeadless: {e}"))?;

        let child_stdin = match child.stdin.take() {
            Some(s) => s,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("failed to capture Ghidra stdin pipe".to_string());
            }
        };
        let child_stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("failed to capture Ghidra stdout pipe".to_string());
            }
        };

        let mut stdout = BufReader::new(child_stdout);
        let (protocol, function_count) = match wait_for_ready(&mut stdout) {
            Ok(info) => info,
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(err);
            }
        };

        Ok(Self {
            child,
            stdin: BufWriter::new(child_stdin),
            stdout,
            token,
            next_id: 1,
            protocol,
            function_count,
            last_activity: Instant::now(),
            idle_timeout: Duration::from_secs(DEFAULT_IDLE_TIMEOUT_SECS),
        })
    }

    /// Returns the `#DCB` protocol version reported by the running bridge script.
    #[must_use]
    pub const fn protocol(&self) -> u32 {
        self.protocol
    }

    /// Returns the internal function count reported during `#DCB-READY`.
    #[must_use]
    pub const fn function_count(&self) -> u64 {
        self.function_count
    }

    /// Returns the timestamp of the most recent completed command or startup.
    #[must_use]
    pub const fn last_activity(&self) -> Instant {
        self.last_activity
    }

    /// Returns whether the session has exceeded its configured idle timeout.
    #[must_use]
    pub fn is_idle_expired(&self) -> bool {
        self.last_activity.elapsed() >= self.idle_timeout
    }

    /// Updates the idle timeout threshold tracked by this session.
    pub fn set_idle_timeout(&mut self, timeout: Duration) {
        self.idle_timeout = timeout;
    }

    /// Queries high-level metadata about the loaded Ghidra program.
    pub fn info(&mut self) -> Result<serde_json::Value, String> {
        self.send_command("info", &[])
    }

    /// Lists all internal functions in the loaded Ghidra program.
    pub fn list_functions(&mut self) -> Result<serde_json::Value, String> {
        self.send_command("functions", &[])
    }

    /// Decompiles a target function (name, full name, or address) with a timeout in seconds.
    pub fn decompile_function(
        &mut self,
        target: &str,
        timeout_secs: u32,
    ) -> Result<serde_json::Value, String> {
        self.send_command(
            "decompile",
            &[encode_base64(target.as_bytes()), timeout_secs.to_string()],
        )
    }

    /// Fetches a composite function dossier (metadata, C pseudocode, disassembly, callers,
    /// callees, and referenced strings) in a single round-trip.
    pub fn function_dossier(
        &mut self,
        target: &str,
        timeout_secs: u32,
    ) -> Result<serde_json::Value, String> {
        self.send_command(
            "dossier",
            &[encode_base64(target.as_bytes()), timeout_secs.to_string()],
        )
    }

    /// Queries callers, callees, and incoming references for a function or address.
    pub fn xrefs(&mut self, target: &str) -> Result<serde_json::Value, String> {
        self.send_command("xrefs", &[encode_base64(target.as_bytes())])
    }

    /// Lists defined strings in the program with pagination and case-insensitive substring filter.
    pub fn list_strings(
        &mut self,
        offset: usize,
        limit: usize,
        filter: &str,
    ) -> Result<serde_json::Value, String> {
        self.send_command(
            "strings",
            &[
                offset.to_string(),
                limit.to_string(),
                encode_base64(filter.as_bytes()),
            ],
        )
    }

    /// Reads raw bytes from initialized program memory starting at `addr`.
    pub fn read_bytes(&mut self, addr: &str, length: usize) -> Result<serde_json::Value, String> {
        self.send_command(
            "read_bytes",
            &[encode_base64(addr.as_bytes()), length.to_string()],
        )
    }

    /// Searches initialized memory blocks for a hex byte pattern with optional `??` wildcards.
    pub fn search_bytes(
        &mut self,
        hex_pattern: &str,
        limit: usize,
    ) -> Result<serde_json::Value, String> {
        self.send_command(
            "search_bytes",
            &[encode_base64(hex_pattern.as_bytes()), limit.to_string()],
        )
    }

    /// Lists memory blocks / segments with address bounds and rwx permissions.
    pub fn list_segments(&mut self) -> Result<serde_json::Value, String> {
        self.send_command("segments", &[])
    }

    /// Renames a single function inside a Ghidra transaction.
    pub fn rename_function(
        &mut self,
        target: &str,
        new_name: &str,
    ) -> Result<serde_json::Value, String> {
        self.send_command(
            "rename",
            &[
                encode_base64(target.as_bytes()),
                encode_base64(new_name.as_bytes()),
            ],
        )
    }

    /// Renames multiple functions in a single transaction from a JSON array payload.
    pub fn batch_rename(&mut self, pairs_json: &str) -> Result<serde_json::Value, String> {
        self.send_command("batch_rename", &[encode_base64(pairs_json.as_bytes())])
    }

    /// Parses C struct/union/enum/typedef declarations into the program's DataTypeManager.
    pub fn define_types(&mut self, c_decls: &str) -> Result<serde_json::Value, String> {
        self.send_command("define_types", &[encode_base64(c_decls.as_bytes())])
    }

    /// Applies an optional C signature and/or plate comment to a target function.
    pub fn annotate_function(
        &mut self,
        target: &str,
        signature: &str,
        comment: &str,
    ) -> Result<serde_json::Value, String> {
        self.send_command(
            "annotate_function",
            &[
                encode_base64(target.as_bytes()),
                encode_base64(signature.as_bytes()),
                encode_base64(comment.as_bytes()),
            ],
        )
    }

    /// Persists in-memory edits to the Ghidra project database.
    pub fn checkpoint(&mut self) -> Result<serde_json::Value, String> {
        self.send_command("checkpoint", &[])
    }

    /// Decompiles all non-external functions in parallel into `out_dir` using `workers`
    /// independent decompiler interfaces.
    pub fn decompile_all(
        &mut self,
        out_dir: &Path,
        workers: usize,
        timeout_secs: u32,
    ) -> Result<serde_json::Value, String> {
        let clamped_workers = workers.clamp(1, 16);
        let dir_str = out_dir.to_string_lossy();
        self.send_command(
            "decompile_all",
            &[
                encode_base64(dir_str.as_bytes()),
                clamped_workers.to_string(),
                timeout_secs.to_string(),
            ],
        )
    }

    /// Cleanly terminates the persistent Ghidra bridge process.
    pub fn quit(mut self) -> Result<serde_json::Value, String> {
        let res = self.send_command("quit", &[]);
        let _ = self.child.wait();
        res
    }

    fn send_command(
        &mut self,
        command: &str,
        args: &[String],
    ) -> Result<serde_json::Value, String> {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        let id_str = id.to_string();

        let mut frame = String::with_capacity(self.token.len() + command.len() + 32);
        frame.push_str(&self.token);
        frame.push('\t');
        frame.push_str(&id_str);
        frame.push('\t');
        frame.push_str(command);
        for arg in args {
            frame.push('\t');
            frame.push_str(arg);
        }
        frame.push('\n');

        self.stdin
            .write_all(frame.as_bytes())
            .map_err(|e| format!("failed writing to Ghidra bridge stdin: {e}"))?;
        self.stdin
            .flush()
            .map_err(|e| format!("failed flushing Ghidra bridge stdin: {e}"))?;

        let mut line = String::new();
        loop {
            line.clear();
            let n = self
                .stdout
                .read_line(&mut line)
                .map_err(|e| format!("failed reading from Ghidra bridge stdout: {e}"))?;
            if n == 0 {
                return Err("Ghidra bridge closed stdout unexpectedly".to_string());
            }
            let trimmed = line.trim_end_matches(['\r', '\n']);
            if let Some(fatal) = trimmed.strip_prefix("#DCB-FATAL\t") {
                return Err(format!("Ghidra bridge fatal error: {fatal}"));
            }
            if trimmed.starts_with("#DCB-PROGRESS\t") || trimmed.starts_with("#DCB-NOTE\t") {
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("#DCB\t") {
                let mut parts = rest.splitn(3, '\t');
                let resp_id = parts.next().unwrap_or("");
                let status = parts.next().unwrap_or("");
                let payload = parts.next().unwrap_or("");
                if resp_id != id_str {
                    continue;
                }
                self.last_activity = Instant::now();
                if status == "ok" {
                    return serde_json::from_str(payload)
                        .map_err(|e| format!("invalid JSON from Ghidra bridge: {e}"));
                }
                let err_msg =
                    serde_json::from_str::<String>(payload).unwrap_or_else(|_| payload.to_string());
                return Err(format!(
                    "Ghidra bridge command `{command}` failed: {err_msg}"
                ));
            }
        }
    }
}

impl Drop for GhidraSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn headless_launcher(ghidra_home: &Path) -> PathBuf {
    let name = if cfg!(windows) {
        "analyzeHeadless.bat"
    } else {
        "analyzeHeadless"
    };
    ghidra_home.join("support").join(name)
}

fn derive_java_home(java_path: &Path) -> Option<PathBuf> {
    let bin_dir = java_path.parent()?;
    if bin_dir.file_name().and_then(|n| n.to_str()) == Some("bin") {
        bin_dir.parent().map(Path::to_path_buf)
    } else {
        None
    }
}

fn detect_project_name(project_dir: &Path) -> String {
    if let Ok(entries) = std::fs::read_dir(project_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|e| e.to_str()) == Some("gpr")
                && let Some(stem) = p.file_stem().and_then(|s| s.to_str())
                && !stem.is_empty()
            {
                return stem.to_string();
            }
        }
    }
    "decompilator".to_string()
}

fn wait_for_ready(stdout: &mut BufReader<ChildStdout>) -> Result<(u32, u64), String> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = stdout
            .read_line(&mut line)
            .map_err(|e| format!("failed reading Ghidra startup stdout: {e}"))?;
        if n == 0 {
            return Err("Ghidra bridge exited before sending #DCB-READY".to_string());
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if let Some(fatal) = trimmed.strip_prefix("#DCB-FATAL\t") {
            return Err(format!("Ghidra bridge fatal error during startup: {fatal}"));
        }
        if let Some(rest) = trimmed.strip_prefix("#DCB-READY\t") {
            let mut parts = rest.split('\t');
            let proto = parts
                .next()
                .and_then(|s| s.parse::<u32>().ok())
                .ok_or_else(|| format!("malformed #DCB-READY protocol: {trimmed}"))?;
            let count = parts
                .next()
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            return Ok((proto, count));
        }
    }
}

fn generate_session_token(program_name: &str) -> String {
    let seq = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let now_nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let stack_marker = format!("{:p}", &seq);

    let mut hasher = Sha256::new();
    hasher.update(b"decompilator-rs-bridge-token-v2:");
    hasher.update(pid.to_le_bytes());
    hasher.update(seq.to_le_bytes());
    hasher.update(now_nanos.to_le_bytes());
    hasher.update(stack_marker.as_bytes());
    hasher.update(program_name.as_bytes());
    let digest = hasher.finalize();

    let mut hex = String::with_capacity(64);
    for b in digest {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        hex.push(char::from(HEX[usize::from(b >> 4)]));
        hex.push(char::from(HEX[usize::from(b & 0x0f)]));
    }
    hex
}

/// Pure RFC 4648 standard Base64 encoder for `#DCB` protocol arguments.
#[must_use]
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3).saturating_mul(4));
    let mut chunks = input.chunks_exact(3);
    for chunk in &mut chunks {
        let b0 = usize::from(chunk[0]);
        let b1 = usize::from(chunk[1]);
        let b2 = usize::from(chunk[2]);
        out.push(char::from(TABLE[b0 >> 2]));
        out.push(char::from(TABLE[((b0 & 0x03) << 4) | (b1 >> 4)]));
        out.push(char::from(TABLE[((b1 & 0x0f) << 2) | (b2 >> 6)]));
        out.push(char::from(TABLE[b2 & 0x3f]));
    }
    let rem = chunks.remainder();
    match rem.len() {
        1 => {
            let b0 = usize::from(rem[0]);
            out.push(char::from(TABLE[b0 >> 2]));
            out.push(char::from(TABLE[(b0 & 0x03) << 4]));
            out.push('=');
            out.push('=');
        }
        2 => {
            let b0 = usize::from(rem[0]);
            let b1 = usize::from(rem[1]);
            out.push(char::from(TABLE[b0 >> 2]));
            out.push(char::from(TABLE[((b0 & 0x03) << 4) | (b1 >> 4)]));
            out.push(char::from(TABLE[(b1 & 0x0f) << 2]));
            out.push('=');
        }
        _ => {}
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn session_token_is_64_lowercase_hex_and_unique() {
        let t1 = generate_session_token("prog_a");
        let t2 = generate_session_token("prog_a");
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert_ne!(t1, t2);
        assert!(
            t1.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
    }
}
