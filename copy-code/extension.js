"use strict";
// Copy Code: the editor half of the Copy Code mod for Claude Code.
//
// The mod draws a copy button under Claude's reply for each piece of inline code, and a run button for each one that
// is a command. A run button opens a link that this extension answers:
//
//   <scheme>://<this extension's id>/run?shell=pwsh|bash|default&cmd=<base64url>[&confirm=1]&token=<secret>
//
// and the command is typed into this window's own terminal, started in the first workspace folder.
//
// The secret is in <home>/.copy-code/bridge.json, which this extension writes and the mod reads, with the editor's
// link scheme and this extension's id. A link without it is
// refused: any web page can open a link, and only a program on this computer can read that file.

const vscode = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SHELLS, bridgeFile, parseRun, tokenOf } = require("./core");

const BRIDGE_DIR = path.join(os.homedir(), ".copy-code");
const BRIDGE_FILE = path.join(BRIDGE_DIR, "bridge.json");
const INSTALL_MOD = "claude plugin install copy-code --marketplace r-spring/copy-code";
const ASKED_KEY = "copyCode.askedToInstallMod";
const IS_WINDOWS = process.platform === "win32";

const readText = (file) => {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
};

/** Makes the bridge file right for this editor: one lasting token, this editor's link scheme, this extension's id. */
function writeBridge(id) {
	const { text } = bridgeFile(readText(BRIDGE_FILE), vscode.env.uriScheme, id.toLowerCase());
	if (text === null) return;
	fs.mkdirSync(BRIDGE_DIR, { recursive: true, mode: 0o700 });
	fs.writeFileSync(BRIDGE_FILE, text, { mode: 0o600 });
}

/** The first of the names that is a file in a folder on PATH, or undefined. */
function onPath(...names) {
	for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
		for (const name of names) {
			const file = path.join(dir, name);
			if (fs.existsSync(file)) return file;
		}
	}
	return undefined;
}

function gitBash() {
	const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")];
	return roots.filter(Boolean).map((root) => path.join(root, "Git", "bin", "bash.exe")).find((file) => fs.existsSync(file));
}

function shellOptions(shell, cwd) {
	const settings = vscode.workspace.getConfiguration("copyCode");
	const name = SHELLS[shell];
	if (shell === "bash") {
		const shellPath = settings.get("bashPath") || (IS_WINDOWS && gitBash()) || "bash";
		return { name, shellPath, shellArgs: ["--login", "-i"], cwd };
	}
	if (shell === "pwsh") {
		const shellPath = settings.get("powershellPath") || (IS_WINDOWS ? onPath("pwsh.exe") ?? "powershell.exe" : "pwsh");
		return { name, shellPath, shellArgs: ["-NoLogo"], cwd };
	}
	return { name, cwd }; // the editor's default terminal
}

/** This window's terminal for the shell, reused while it is open. */
function terminalFor(shell) {
	const open = vscode.window.terminals.find((t) => t.name === SHELLS[shell] && t.exitStatus === undefined);
	if (open) return open;
	const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	return vscode.window.createTerminal(shellOptions(shell, folder));
}

function run(request) {
	const terminal = terminalFor(request.shell);
	terminal.show(false);
	terminal.sendText(request.cmd, !request.confirm); // confirm: typed, waiting for Enter
}

function installMod() {
	const terminal = vscode.window.createTerminal({ name: "Copy Code: install the mod" });
	terminal.show(false);
	terminal.sendText(INSTALL_MOD, true);
}

/** True when a Claude Code settings or plugin file on this computer already names the mod. */
function modIsKnown() {
	const root = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
	return ["settings.json", path.join("plugins", "installed_plugins.json")].some((file) => readText(path.join(root, file))?.includes("copy-code"));
}

/** Once per editor: offer to install the mod, which draws the buttons. */
async function offerMod(context) {
	if (context.globalState.get(ASKED_KEY) || modIsKnown()) return;
	const answer = await vscode.window.showInformationMessage(
		"Copy Code: the buttons under Claude's replies are drawn by a Claude Code mod. Install it now?",
		"Install the mod",
		"Not now",
		"Don't ask again",
	);
	if (answer === "Install the mod") installMod();
	if (answer === "Install the mod" || answer === "Don't ask again") await context.globalState.update(ASKED_KEY, true);
}

exports.activate = (context) => {
	try {
		writeBridge(context.extension.id);
	} catch (error) {
		vscode.window.showWarningMessage(`Copy Code: could not write ${BRIDGE_FILE}, so run buttons stay hidden. ${error.message}`);
	}

	context.subscriptions.push(
		vscode.commands.registerCommand("copyCode.installMod", installMod),
		vscode.window.registerUriHandler({
			handleUri(uri) {
				if (uri.path !== "/run") return undefined;
				const request = parseRun(uri.query, tokenOf(readText(BRIDGE_FILE) ?? ""));
				if (request.refused) return vscode.window.showWarningMessage(`Copy Code ran nothing: a link was opened, but ${request.refused}.`);
				return run(request);
			},
		}),
	);

	void offerMod(context);
};

exports.deactivate = () => {};
