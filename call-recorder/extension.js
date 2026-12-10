const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const vscode = require("vscode");

const SCRIPT_PATH = path.join(__dirname, "record_call.py");
const DEPENDENCY = "PyAudioWPatch";
const EXIT_MISSING_DEPENDENCY = 3; // record_call.py exits with this when PyAudioWPatch is absent

let statusBarItem = null;
let outputChannel = null;
let activeProc = null;
let timerHandle = null;
let state = "idle"; // "idle" | "recording" | "processing"
let startMs = 0;

function formatMmSs(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

function slugify(text) {
  const slug = String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "call";
}

function setting(name) {
  return String(vscode.workspace.getConfiguration("callRecorder").get(name) || "").trim();
}

function flag(name) {
  return vscode.workspace.getConfiguration("callRecorder").get(name) === true;
}

function expandHome(p) {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(1)) : p;
}

function workspaceDir() {
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders[0] ? folders[0].uri.fsPath : "";
}

// The config file the script reads too, so the command line and this button share one set of defaults.
function sharedConfig() {
  try {
    const file = path.join(process.env.APPDATA || path.join(os.homedir(), ".config"), "call-recorder", "config.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    return data && typeof data === "object" ? data : {};
  } catch (_) {
    return {};
  }
}

function pythonCommand() {
  const shared = sharedConfig().python;
  return expandHome(setting("pythonPath") || (typeof shared === "string" ? shared.trim() : "") || "python");
}

// Settings left empty are not passed, so the script falls back to its config file and built-in defaults.
function recordArgs() {
  const args = [SCRIPT_PATH, "call"];
  const out = setting("outputFolder");
  if (out) args.push("--out", path.resolve(workspaceDir() || os.homedir(), expandHome(out)));
  const pairs = [
    ["device", "--device"],
    ["yourName", "--name"],
    ["language", "--language"],
    ["whisperCliPath", "--whisper-cli"],
    ["whisperModelPath", "--whisper-model"],
  ];
  for (const [name, option] of pairs) {
    const value = setting(name);
    if (value) args.push(option, name.endsWith("Path") ? expandHome(value) : value);
  }
  if (flag("splitStereo")) args.push("--split");
  if (flag("keepStems")) args.push("--stems");
  return args;
}

function runPython(args) {
  const cwd = workspaceDir();
  return spawn(pythonCommand(), args, {
    cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
    env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function setIdle() {
  state = "idle";
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
  activeProc = null;
  if (!statusBarItem) return;
  statusBarItem.text = "$(mic) Rec Call";
  statusBarItem.backgroundColor = undefined;
  statusBarItem.tooltip = "Record a call: the caller and your microphone. Click again to stop.";
}

function setRecording() {
  state = "recording";
  startMs = Date.now();
  if (!statusBarItem) return;
  statusBarItem.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
  statusBarItem.tooltip = "Recording the caller and your microphone. Click to stop.";
  statusBarItem.text = "$(primitive-square) REC 00:00";
  if (timerHandle) clearInterval(timerHandle);
  timerHandle = setInterval(() => {
    if (state === "recording" && statusBarItem) {
      statusBarItem.text = `$(primitive-square) REC ${formatMmSs(Date.now() - startMs)}`;
    }
  }, 1000);
}

function setProcessing() {
  state = "processing";
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
  if (!statusBarItem) return;
  statusBarItem.text = "$(sync~spin) Finishing call...";
  statusBarItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  statusBarItem.tooltip = "Mixing the audio and writing the transcript...";
}

async function renameRecording(audioPath, transcriptPath) {
  const label = await vscode.window.showInputBox({
    prompt: "Call label for the file names and the transcript heading",
    placeHolder: "for example: Dentist, Insurance claim",
    ignoreFocusOut: true,
  });
  if (!label || !label.trim()) return;

  const trimmed = label.trim();
  const oldStem = audioPath.replace(/\.wav$/i, "");
  const stampMatch = path.basename(oldStem).match(/^(\d{4}-\d{2}-\d{2}_\d{6})_/);
  const stamp = stampMatch ? stampMatch[1] : path.basename(oldStem);
  const newStem = path.join(path.dirname(oldStem), `${stamp}_${slugify(trimmed)}`);
  if (newStem === oldStem) return;

  for (const suffix of [".wav", "_caller.wav", "_mic.wav"]) {
    if (fs.existsSync(oldStem + suffix)) fs.renameSync(oldStem + suffix, newStem + suffix);
  }
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    const newTranscriptPath = `${newStem}-transcript.md`;
    const md = fs
      .readFileSync(transcriptPath, "utf8")
      .replace(/^# Call Transcript: .*$/m, () => `# Call Transcript: ${trimmed}`)
      .replace(`\`${path.basename(oldStem)}.wav\``, () => `\`${path.basename(newStem)}.wav\``);
    fs.writeFileSync(newTranscriptPath, md, "utf8");
    fs.unlinkSync(transcriptPath);
    await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(newTranscriptPath));
  }
}

function installDependency() {
  outputChannel.show(true);
  outputChannel.appendLine(`Installing ${DEPENDENCY} for ${pythonCommand()}...`);
  const proc = runPython(["-m", "pip", "install", DEPENDENCY]);
  proc.stdout.on("data", (chunk) => outputChannel.append(chunk.toString("utf8")));
  proc.stderr.on("data", (chunk) => outputChannel.append(chunk.toString("utf8")));
  proc.on("error", (err) => reportSpawnError(err));
  proc.on("close", (code) => {
    if (code === 0) {
      vscode.window.showInformationMessage(`${DEPENDENCY} is installed. Click Rec Call to record.`);
    } else {
      vscode.window.showErrorMessage(`Installing ${DEPENDENCY} failed (exit ${code}). See the Call Recorder log.`);
    }
  });
}

async function reportSpawnError(err) {
  outputChannel.appendLine(`Process error: ${err.message}`);
  const missing = err.code === "ENOENT";
  const pick = await vscode.window.showErrorMessage(
    missing
      ? `Call Recorder could not start Python ("${pythonCommand()}"). Install Python 3.10 or newer, or set its path.`
      : `Call Recorder error: ${err.message}`,
    "Open Settings"
  );
  if (pick === "Open Settings") {
    vscode.commands.executeCommand("workbench.action.openSettings", "callRecorder.pythonPath");
  }
}

function startRecording() {
  outputChannel.appendLine(`[${new Date().toISOString()}] Starting to record`);

  const proc = runPython(recordArgs());
  activeProc = proc;
  setRecording();

  let savedAudio = "";
  let savedTranscript = "";
  let stdoutBuf = "";

  const readLine = (rawLine) => {
    const line = rawLine.replace(/^\r+/, "").trim();
    if (!line || line.startsWith("Recording ")) return;
    outputChannel.appendLine(line);
    if (line.startsWith("Saved audio:")) {
      savedAudio = line.slice("Saved audio:".length).trim();
    } else if (line.startsWith("Saved transcript:")) {
      savedTranscript = line.slice("Saved transcript:".length).trim();
    }
  };

  proc.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || "";
    lines.forEach(readLine);
  });

  proc.stderr.on("data", (chunk) => {
    outputChannel.append(chunk.toString("utf8"));
  });

  let failedToStart = false;
  proc.stdin.on("error", () => {}); // a write to a process that never started; "error" below reports it
  proc.on("error", (err) => {
    failedToStart = true;
    if (activeProc === proc) setIdle();
    reportSpawnError(err);
  });

  proc.on("close", async (code) => {
    readLine(stdoutBuf);
    if (activeProc === proc) setIdle();
    if (failedToStart) return;

    if (code === 0 && savedAudio) {
      const hasTranscript = savedTranscript && fs.existsSync(savedTranscript);
      if (hasTranscript) {
        await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(savedTranscript));
      }
      const choice = await vscode.window.showInformationMessage(
        hasTranscript ? "Call recorded and transcribed." : "Call recorded. No transcript: see the Call Recorder log.",
        "Rename",
        "Show in Folder"
      );
      if (choice === "Rename") {
        try {
          await renameRecording(savedAudio, hasTranscript ? savedTranscript : "");
        } catch (err) {
          vscode.window.showErrorMessage(`Rename failed: ${err.message}`);
        }
      } else if (choice === "Show in Folder") {
        vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(savedAudio));
      }
    } else if (code === EXIT_MISSING_DEPENDENCY) {
      const pick = await vscode.window.showErrorMessage(
        `Call Recorder needs the Python package ${DEPENDENCY}.`,
        "Install It"
      );
      if (pick === "Install It") installDependency();
    } else if (code !== null && code !== 0) {
      const pick = await vscode.window.showErrorMessage(`Call Recorder failed (exit ${code}).`, "Show Log");
      if (pick === "Show Log") outputChannel.show(true);
    }
  });
}

function stopRecording() {
  if (!activeProc) {
    setIdle();
    return;
  }
  setProcessing();
  outputChannel.appendLine(`[${new Date().toISOString()}] Stopping; mixing and transcribing`);
  try {
    // The script stops recording when it reads a line on its standard input.
    activeProc.stdin.write("\n");
    activeProc.stdin.end();
  } catch (err) {
    outputChannel.appendLine(`Could not tell the recorder to stop: ${err.message}`);
  }
}

function toggleRecording() {
  if (state === "idle") {
    startRecording();
  } else if (state === "recording") {
    stopRecording();
  } else {
    vscode.window.showInformationMessage("Call Recorder is still mixing and transcribing the last call.");
  }
}

function listDevices() {
  outputChannel.show(true);
  outputChannel.appendLine("Audio devices (put part of a name in the callRecorder.device setting):");
  const proc = runPython([SCRIPT_PATH, "--list"]);
  proc.stdout.on("data", (chunk) => outputChannel.append(chunk.toString("utf8")));
  proc.stderr.on("data", (chunk) => outputChannel.append(chunk.toString("utf8")));
  proc.on("error", (err) => reportSpawnError(err));
  proc.on("close", async (code) => {
    if (code !== EXIT_MISSING_DEPENDENCY) return;
    const pick = await vscode.window.showErrorMessage(
      `Call Recorder needs the Python package ${DEPENDENCY}.`,
      "Install It"
    );
    if (pick === "Install It") installDependency();
  });
}

function activate(context) {
  if (process.platform !== "win32") {
    const windowsOnly = () =>
      vscode.window.showWarningMessage("Call Recorder works on Windows only: it records through Windows audio (WASAPI).");
    context.subscriptions.push(
      vscode.commands.registerCommand("callRecorder.toggle", windowsOnly),
      vscode.commands.registerCommand("callRecorder.listDevices", windowsOnly),
      vscode.commands.registerCommand("callRecorder.installDependency", windowsOnly)
    );
    return;
  }

  outputChannel = vscode.window.createOutputChannel("Call Recorder");
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = "callRecorder.toggle";
  setIdle();
  statusBarItem.show();

  context.subscriptions.push(
    outputChannel,
    statusBarItem,
    vscode.commands.registerCommand("callRecorder.toggle", toggleRecording),
    vscode.commands.registerCommand("callRecorder.listDevices", listDevices),
    vscode.commands.registerCommand("callRecorder.installDependency", installDependency)
  );
}

function deactivate() {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
  if (activeProc && state === "recording") {
    try {
      activeProc.stdin.write("\n");
      activeProc.stdin.end();
    } catch (_) {}
  }
}

module.exports = { activate, deactivate };
