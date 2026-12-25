"use strict";
// Reload Button: one status bar button that reloads this window, the same as Developer: Reload Window.
// It reads nothing, writes nothing and opens no connection.

const vscode = require("vscode");

const SIDES = {
	left: vscode.StatusBarAlignment.Left,
	right: vscode.StatusBarAlignment.Right,
};

function makeButton() {
	const settings = vscode.workspace.getConfiguration("reloadButton");
	// A side that is not one of the two (a typing mistake in settings.json) means left.
	const wanted = settings.get("side");
	const side = Object.hasOwn(SIDES, wanted) ? SIDES[wanted] : SIDES.left;
	const button = vscode.window.createStatusBarItem("reloadButton.reload", side, 0);
	button.name = "Reload Button";
	button.text = settings.get("showLabel") === false ? "$(refresh)" : "$(refresh) Reload";
	button.tooltip = "Reload this window";
	// What a screen reader says, with or without the label.
	button.accessibilityInformation = { label: "Reload window", role: "button" };
	button.command = "workbench.action.reloadWindow";
	button.show();
	return button;
}

exports.activate = (context) => {
	let button = makeButton();
	context.subscriptions.push(
		{ dispose: () => button.dispose() },
		// A changed setting takes effect at once: the button is made again.
		vscode.workspace.onDidChangeConfiguration((change) => {
			if (!change.affectsConfiguration("reloadButton")) return;
			button.dispose();
			button = makeButton();
		}),
	);
};

exports.deactivate = () => {};
