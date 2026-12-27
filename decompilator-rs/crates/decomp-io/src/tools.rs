//! Read-only discovery of optional external decompilation and unpacking tools.
//!
//! Inspects `PATH`, well-known environment variables (`JAVA_HOME`,
//! `GHIDRA_INSTALL_DIR`, `JADX_HOME`), and standard installation directories
//! without executing untrusted files or downloading anything.

use std::env;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Discovery result for a single optional external tool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCheck {
    /// Stable machine identifier (e.g. `"ghidra"`, `"jadx"`, `"7z"`).
    pub id: String,
    /// Human-readable display name.
    pub name: String,
    /// Whether an executable or installation directory was found on this machine.
    pub found: bool,
    /// Resolved executable or launcher path, when found.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Additional context (e.g. which environment variable or search path matched).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

/// Complete read-only workstation tool availability report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DoctorReport {
    /// Operating system reported by `std::env::consts::OS`.
    pub os: String,
    /// CPU architecture reported by `std::env::consts::ARCH`.
    pub arch: String,
    /// Per-tool discovery results.
    pub tools: Vec<ToolCheck>,
}

/// Runs read-only discovery for all supported optional external tools.
#[must_use]
pub fn run_doctor() -> DoctorReport {
    let tools = vec![
        check_java(),
        check_ghidra(),
        check_jadx(),
        check_simple_tool("vineflower", "Vineflower", &["vineflower"]),
        check_simple_tool("cfr", "CFR Java Decompiler", &["cfr"]),
        check_ilspycmd(),
        check_7z(),
        check_simple_tool("innounp", "Inno Setup Unpacker (innounp)", &["innounp"]),
        check_simple_tool("innoextract", "innoextract", &["innoextract"]),
        check_simple_tool("lessmsi", "lessmsi", &["lessmsi"]),
        check_simple_tool("upx", "UPX", &["upx"]),
        check_simple_tool("pycdc", "Decompyle++ (pycdc)", &["pycdc"]),
        check_simple_tool("pycdas", "Decompyle++ Disassembler (pycdas)", &["pycdas"]),
        check_simple_tool("wasm-decompile", "WABT wasm-decompile", &["wasm-decompile"]),
        check_simple_tool("wasm2wat", "WABT wasm2wat", &["wasm2wat"]),
        check_rizin(),
    ];

    DoctorReport {
        os: env::consts::OS.to_string(),
        arch: env::consts::ARCH.to_string(),
        tools,
    }
}

fn check_java() -> ToolCheck {
    let exe_name = if cfg!(windows) { "java.exe" } else { "java" };
    if let Ok(java_home) = env::var("JAVA_HOME") {
        let candidate = PathBuf::from(&java_home).join("bin").join(exe_name);
        if candidate.is_file() {
            return found_tool(
                "java",
                "Java Runtime (JDK/JRE)",
                &candidate,
                Some("Found via JAVA_HOME".to_string()),
            );
        }
    }
    if let Some(found) = find_on_path(&["java"]) {
        return found_tool(
            "java",
            "Java Runtime (JDK/JRE)",
            &found,
            Some("Found on PATH".to_string()),
        );
    }
    let extra_roots: &[&str] = if cfg!(windows) {
        &[
            r"C:\Program Files\Eclipse Adoptium",
            r"C:\Program Files\Java",
            r"C:\Program Files\Microsoft",
        ]
    } else {
        &[
            "/opt/homebrew/opt/openjdk",
            "/usr/lib/jvm",
            "/Library/Java/JavaVirtualMachines",
        ]
    };
    for root in extra_roots {
        if let Some(found) = find_bin_in_subdirs(Path::new(root), exe_name) {
            return found_tool(
                "java",
                "Java Runtime (JDK/JRE)",
                &found,
                Some(format!("Found under {root}")),
            );
        }
    }
    missing_tool(
        "java",
        "Java Runtime (JDK/JRE)",
        "Required for Ghidra and JADX; set JAVA_HOME or install JDK 21+.",
    )
}

fn check_ghidra() -> ToolCheck {
    let launcher = if cfg!(windows) {
        "analyzeHeadless.bat"
    } else {
        "analyzeHeadless"
    };
    if let Ok(dir) = env::var("GHIDRA_INSTALL_DIR") {
        let candidate = PathBuf::from(&dir).join("support").join(launcher);
        if candidate.is_file() {
            return found_tool(
                "ghidra",
                "Ghidra Headless",
                &candidate,
                Some("Found via GHIDRA_INSTALL_DIR".to_string()),
            );
        }
    }
    if let Some(found) = find_on_path(&["analyzeHeadless", "analyzeHeadless.bat"]) {
        return found_tool(
            "ghidra",
            "Ghidra Headless",
            &found,
            Some("Found on PATH".to_string()),
        );
    }
    for base in ghidra_search_roots() {
        let direct = base.join("support").join(launcher);
        if direct.is_file() {
            return found_tool(
                "ghidra",
                "Ghidra Headless",
                &direct,
                Some("Found in standard install directory".to_string()),
            );
        }
        if let Ok(entries) = std::fs::read_dir(&base) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let lower = name.to_string_lossy().to_ascii_lowercase();
                if lower.contains("ghidra") {
                    let cand = entry.path().join("support").join(launcher);
                    if cand.is_file() {
                        return found_tool(
                            "ghidra",
                            "Ghidra Headless",
                            &cand,
                            Some("Found in standard install directory".to_string()),
                        );
                    }
                }
            }
        }
    }
    missing_tool(
        "ghidra",
        "Ghidra Headless",
        "Set GHIDRA_INSTALL_DIR to your Ghidra 11.x or 12.x installation.",
    )
}

fn check_jadx() -> ToolCheck {
    let exe_name = if cfg!(windows) { "jadx.bat" } else { "jadx" };
    if let Ok(home) = env::var("JADX_HOME") {
        let cand = PathBuf::from(&home).join("bin").join(exe_name);
        if cand.is_file() {
            return found_tool(
                "jadx",
                "JADX (Android/Java Decompiler)",
                &cand,
                Some("Found via JADX_HOME".to_string()),
            );
        }
    }
    if let Some(found) = find_on_path(&["jadx", "jadx.bat"]) {
        return found_tool(
            "jadx",
            "JADX (Android/Java Decompiler)",
            &found,
            Some("Found on PATH".to_string()),
        );
    }
    missing_tool(
        "jadx",
        "JADX (Android/Java Decompiler)",
        "Install jadx or set JADX_HOME for DEX/APK decompilation.",
    )
}

fn check_ilspycmd() -> ToolCheck {
    if let Some(found) = find_on_path(&["ilspycmd"]) {
        return found_tool(
            "ilspycmd",
            "ILSpy CLI (.NET Decompiler)",
            &found,
            Some("Found on PATH".to_string()),
        );
    }
    if let Some(home) = user_home_dir() {
        let exe = if cfg!(windows) {
            "ilspycmd.exe"
        } else {
            "ilspycmd"
        };
        let cand = home.join(".dotnet").join("tools").join(exe);
        if cand.is_file() {
            return found_tool(
                "ilspycmd",
                "ILSpy CLI (.NET Decompiler)",
                &cand,
                Some("Found in ~/.dotnet/tools".to_string()),
            );
        }
    }
    missing_tool(
        "ilspycmd",
        "ILSpy CLI (.NET Decompiler)",
        "Install via `dotnet tool install -g ilspycmd` for .NET assemblies.",
    )
}

fn check_7z() -> ToolCheck {
    if let Some(found) = find_on_path(&["7z", "7zz", "7za"]) {
        return found_tool("7z", "7-Zip", &found, Some("Found on PATH".to_string()));
    }
    if cfg!(windows) {
        let candidates = [
            Path::new(r"C:\Program Files\7-Zip\7z.exe"),
            Path::new(r"C:\Program Files (x86)\7-Zip\7z.exe"),
        ];
        for cand in candidates {
            if cand.is_file() {
                return found_tool(
                    "7z",
                    "7-Zip",
                    cand,
                    Some("Found in Program Files".to_string()),
                );
            }
        }
    }
    missing_tool(
        "7z",
        "7-Zip",
        "Optional external unpacker for 7z, NSIS, CAB, DMG, and ISO containers.",
    )
}

fn check_rizin() -> ToolCheck {
    if let Some(found) = find_on_path(&["rizin", "r2", "radare2"]) {
        return found_tool(
            "rizin",
            "Rizin / Radare2",
            &found,
            Some("Found on PATH".to_string()),
        );
    }
    missing_tool(
        "rizin",
        "Rizin / Radare2",
        "Optional fast native binary disassembler/inspector.",
    )
}

fn check_simple_tool(id: &str, name: &str, binaries: &[&str]) -> ToolCheck {
    if let Some(found) = find_on_path(binaries) {
        found_tool(id, name, &found, Some("Found on PATH".to_string()))
    } else {
        missing_tool(id, name, "Not found on PATH.")
    }
}

fn found_tool(id: &str, name: &str, path: &Path, notes: Option<String>) -> ToolCheck {
    ToolCheck {
        id: id.to_string(),
        name: name.to_string(),
        found: true,
        path: Some(path.to_string_lossy().into_owned()),
        notes,
    }
}

fn missing_tool(id: &str, name: &str, notes: &str) -> ToolCheck {
    ToolCheck {
        id: id.to_string(),
        name: name.to_string(),
        found: false,
        path: None,
        notes: Some(notes.to_string()),
    }
}

fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) {
        env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".to_string())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .collect()
    } else {
        Vec::new()
    };

    for dir in env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for name in names {
            let direct = dir.join(name);
            if direct.is_file() {
                return Some(direct);
            }
            if cfg!(windows) && !name.contains('.') {
                for ext in &exts {
                    let with_ext = dir.join(format!("{name}{ext}"));
                    if with_ext.is_file() {
                        return Some(with_ext);
                    }
                }
            }
        }
    }
    None
}

fn find_bin_in_subdirs(root: &Path, exe_name: &str) -> Option<PathBuf> {
    let direct = root.join("bin").join(exe_name);
    if direct.is_file() {
        return Some(direct);
    }
    let entries = std::fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        let cand = p.join("bin").join(exe_name);
        if cand.is_file() {
            return Some(cand);
        }
        let mac_cand = p.join("Contents").join("Home").join("bin").join(exe_name);
        if mac_cand.is_file() {
            return Some(mac_cand);
        }
    }
    None
}

fn ghidra_search_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(home) = user_home_dir() {
        roots.push(home.clone());
        roots.push(home.join("tools"));
        roots.push(home.join("opt"));
    }
    if cfg!(windows) {
        roots.push(PathBuf::from(r"C:\"));
        roots.push(PathBuf::from(r"C:\tools"));
        roots.push(PathBuf::from(r"C:\Program Files"));
    } else {
        roots.push(PathBuf::from("/opt"));
        roots.push(PathBuf::from("/usr/local"));
        roots.push(PathBuf::from("/opt/homebrew/Cellar/ghidra"));
    }
    roots
}

fn user_home_dir() -> Option<PathBuf> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doctor_reports_expected_tool_inventory() {
        let report = run_doctor();
        assert_eq!(report.os, env::consts::OS);
        assert_eq!(report.arch, env::consts::ARCH);
        assert_eq!(report.tools.len(), 16);
        let ids: Vec<&str> = report.tools.iter().map(|t| t.id.as_str()).collect();
        assert!(ids.contains(&"java"));
        assert!(ids.contains(&"ghidra"));
        assert!(ids.contains(&"jadx"));
        assert!(ids.contains(&"vineflower"));
        assert!(ids.contains(&"cfr"));
        assert!(ids.contains(&"ilspycmd"));
        assert!(ids.contains(&"7z"));
        assert!(ids.contains(&"innounp"));
        assert!(ids.contains(&"innoextract"));
        assert!(ids.contains(&"lessmsi"));
        assert!(ids.contains(&"upx"));
        assert!(ids.contains(&"pycdc"));
        assert!(ids.contains(&"pycdas"));
        assert!(ids.contains(&"wasm-decompile"));
        assert!(ids.contains(&"wasm2wat"));
        assert!(ids.contains(&"rizin"));
    }
}
