"use strict";
const assert = require("node:assert");
const { bridgeFile, parseRun, tokenOf } = require("./core");

const b64url = (s) => Buffer.from(s, "utf8").toString("base64url");
const TOKEN = "abcdefghijklmnopqrstuvwxyz012345";
const ID = "r-spring.copy-code-buttons";
const link = (shell, cmd, extra = `&token=${TOKEN}`) => `shell=${shell}&cmd=${b64url(cmd)}${extra}`;

assert.deepStrictEqual(parseRun(link("bash", "make build"), TOKEN), { shell: "bash", cmd: "make build", confirm: false });
assert.deepStrictEqual(parseRun(link("pwsh", "git log -1; Write-Host 'ä;ö'", `&confirm=1&token=${TOKEN}`), TOKEN), {
	shell: "pwsh",
	cmd: "git log -1; Write-Host 'ä;ö'",
	confirm: true,
});
assert.strictEqual(parseRun(link("default", "ls"), TOKEN).shell, "default");
assert.ok(parseRun(link("cmd", "dir"), TOKEN).refused, "unknown shell");
assert.ok(parseRun(link("constructor", "dir"), TOKEN).refused, "an inherited name is not a shell");
assert.ok(parseRun(`shell=pwsh&token=${TOKEN}`, TOKEN).refused, "no command");
assert.ok(parseRun(link("pwsh", "echo a\nRemove-Item x"), TOKEN).refused, "a second line is refused");
assert.ok(parseRun(link("pwsh", "git status", ""), TOKEN).refused, "no token: a link from a web page");
assert.ok(parseRun(link("pwsh", "git status", "&token=wrong"), TOKEN).refused, "wrong token");
assert.ok(parseRun(link("pwsh", "git status", "&token="), "").refused, "no bridge file yet");

const first = bridgeFile(null, "vscode", ID);
assert.strictEqual(tokenOf(first.text), first.token, "a new file holds a new token");
assert.deepStrictEqual(bridgeFile(first.text, "vscode", ID), { token: first.token, text: null }, "a right file is left alone");
const moved = bridgeFile(first.text, "vscodium", ID);
assert.strictEqual(moved.token, first.token, "another editor keeps the token");
assert.strictEqual(JSON.parse(moved.text).scheme, "vscodium");
assert.strictEqual(JSON.parse(moved.text).id, ID, "the file names the extension its links go to");
assert.notStrictEqual(bridgeFile("{ broken", "vscode", ID).token, first.token, "a broken file gets a new token");

console.log("copy-code extension core: 16 checks passed");
