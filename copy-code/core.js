"use strict";
// Pure parts of the extension, tested by test.js without an editor.

const crypto = require("node:crypto");

const SHELLS = {
	pwsh: "Copy Code: PowerShell",
	bash: "Copy Code: Git Bash",
	default: "Copy Code",
};

const TOKEN = /^[A-Za-z0-9_-]{20,200}$/;

/** A new secret for the bridge file: 32 random bytes, base64url. */
const newToken = () => crypto.randomBytes(32).toString("base64url");

/** The token in a bridge file's text, or null when the text is not a bridge file. */
function tokenOf(text) {
	try {
		const { token } = JSON.parse(text);
		return typeof token === "string" && TOKEN.test(token) ? token : null;
	} catch {
		return null;
	}
}

/**
 * What the bridge file should hold for this extension (`id`, the name its links are addressed to) in an editor with
 * this link scheme, given the file's text now (null: no file).
 * The token is kept once made, so every editor window and every Claude session share one. Returns the token and the
 * text to write, or `text: null` when the file is already right.
 */
function bridgeFile(current, scheme, id) {
	const token = (current && tokenOf(current)) || newToken();
	const text = `${JSON.stringify({ token, scheme, id }, null, "\t")}\n`;
	return { token, text: text === current ? null : text };
}

const same = (a, b) => {
	const [x, y] = [Buffer.from(String(a)), Buffer.from(String(b))];
	return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Reads a run request from a link's query: `shell` (pwsh, bash or default), `cmd` (the command, base64url of its
 * UTF-8 bytes), `confirm` (1: type the command but leave Enter to the person) and `token` (the bridge file's secret).
 * Returns `{ shell, cmd, confirm }`, or `{ refused }` with the reason. A link without the right token is refused:
 * any web page can open a link, and only a program on this computer can read the token.
 */
function parseRun(query, token) {
	const params = new URLSearchParams(query);
	const shell = params.get("shell");
	const encoded = params.get("cmd");
	if (!Object.hasOwn(SHELLS, shell) || !encoded) return { refused: "it is not a run request" };
	if (!token || !same(params.get("token") ?? "", token)) return { refused: "it did not come from the Copy Code mod on this computer" };
	const cmd = Buffer.from(encoded, "base64url").toString("utf8");
	// One line only: a newline would run a second command.
	if (!cmd.trim() || /[\r\n]/.test(cmd)) return { refused: "it does not hold one command on one line" };
	return { shell, cmd, confirm: params.get("confirm") === "1" };
}

module.exports = { SHELLS, bridgeFile, newToken, parseRun, tokenOf };
