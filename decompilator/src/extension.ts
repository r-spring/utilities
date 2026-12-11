// Entry point. The VS Code adapter lives in src/vscode; everything else is in src/core,
// which does not depend on VS Code.
export { activate, deactivate } from './vscode/activate.js';
