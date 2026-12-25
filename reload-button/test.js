"use strict";
// Runs extension.js against a stand-in for the editor's API and checks the button it makes.
// No editor is needed: node test.js

const assert = require("node:assert");
const Module = require("node:module");

const Left = 1;
const Right = 2;

let settings = {};
let made = []; // every status bar item made, oldest first
let onChange = null; // the extension's listener for changed settings

const vscode = {
	StatusBarAlignment: { Left, Right },
	workspace: {
		getConfiguration(section) {
			assert.strictEqual(section, "reloadButton");
			return { get: (key) => settings[key] };
		},
		onDidChangeConfiguration(listener) {
			onChange = listener;
			return { dispose() {} };
		},
	},
	window: {
		createStatusBarItem(id, alignment, priority) {
			const item = { id, alignment, priority, shown: false, disposed: false, show() { this.shown = true; }, dispose() { this.disposed = true; } };
			made.push(item);
			return item;
		},
	},
};

const load = Module._load;
Module._load = (request, ...rest) => (request === "vscode" ? vscode : load(request, ...rest));
const extension = require("./extension");

function start(withSettings) {
	settings = withSettings;
	made = [];
	const context = { subscriptions: [] };
	extension.activate(context);
	return context;
}
const change = (section) => onChange({ affectsConfiguration: (asked) => asked === section });
const live = () => made.filter((item) => !item.disposed);

// With no settings: on the left, with its label, shown, and wired to the editor's own reload command.
start({});
assert.strictEqual(made.length, 1);
assert.strictEqual(made[0].alignment, Left);
assert.strictEqual(made[0].text, "$(refresh) Reload");
assert.strictEqual(made[0].command, "workbench.action.reloadWindow");
assert.strictEqual(made[0].shown, true);
assert.strictEqual(made[0].accessibilityInformation.label, "Reload window");

// The two settings.
start({ side: "right", showLabel: false });
assert.strictEqual(made[0].alignment, Right);
assert.strictEqual(made[0].text, "$(refresh)");

// A side that is not left or right means left, a name every object has included.
for (const side of ["middle", "toString", "constructor", 7, null]) {
	start({ side });
	assert.strictEqual(made[0].alignment, Left, `side ${side}`);
}

// A changed setting of ours replaces the button; anyone else's leaves it alone.
const context = start({});
change("editor");
assert.strictEqual(made.length, 1);
settings = { side: "right" };
change("reloadButton");
assert.strictEqual(made.length, 2);
assert.strictEqual(made[0].disposed, true);
assert.strictEqual(made[1].alignment, Right);
assert.strictEqual(made[1].shown, true);
assert.strictEqual(live().length, 1);

// Turning the extension off removes the button that is there now, not only the first one.
for (const subscription of context.subscriptions) subscription.dispose();
assert.strictEqual(live().length, 0);

console.log("reload-button: all checks passed");
