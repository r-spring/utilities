'use strict';
// Takes the README pictures: Decompilator in a real VS Code, on small apps built from samples/ (all made up).
// Linux only, inside a virtual screen, after `npm run build`; .github/workflows/decompilator-preview.yml runs it:
//   xvfb-run -a -s "-screen 0 2400x2000x24" node .github/preview/run.cjs
// It writes preview/: tools.png, demo.gif and deep.png for media/readme/, and the single frames.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');
const { runTests } = require('@vscode/test-electron');

const root = path.resolve(__dirname, '..', '..');
const samples = path.join(__dirname, 'samples');
const out = path.join(root, 'preview');
/** Two real pixels for each VS Code pixel; the title bar (35 high) is cut off. */
const SIZE = { width: 2040, height: 1330, tall: 1810, titleBar: 70 };

const exec = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });

/** Builds the sample apps into `dir`: what someone might find in a downloads folder. */
function buildSamples(dir, work) {
  fs.mkdirSync(dir, { recursive: true });
  const java = path.join(samples, 'java', 'app', 'recipes');
  exec('javac', ['-g', '--release', '17', '-d', path.join(work, 'classes'), ...fs.readdirSync(java).map((f) => path.join(java, f))]);
  exec('jar', ['--create', '--file', path.join(dir, 'recipe-box.jar'), '--main-class', 'app.recipes.RecipeBox', '-C', path.join(work, 'classes'), '.']);

  fs.cpSync(path.join(samples, 'dotnet'), path.join(work, 'dotnet'), { recursive: true });
  exec('dotnet', ['build', 'GardenPlanner.csproj', '-c', 'Release', '-o', path.join(work, 'dotnet-out'), '--nologo'], { cwd: path.join(work, 'dotnet') });
  fs.copyFileSync(path.join(work, 'dotnet-out', 'GardenPlanner.dll'), path.join(dir, 'GardenPlanner.dll'));

  exec('python', ['-c', 'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], dfile="tide_clock.py", doraise=True)', path.join(samples, 'python', 'tide_clock.py'), path.join(dir, 'tide_clock.pyc')]);

  esbuild.buildSync({ entryPoints: [path.join(samples, 'js', 'index.ts')], bundle: true, minify: true, sourcemap: 'inline', outfile: path.join(dir, 'shop-cart.min.js') });

  // The archive: the three programs side by side, and the script in a folder of its own.
  const pack = path.join(work, 'pack');
  fs.cpSync(dir, pack, { recursive: true });
  fs.mkdirSync(path.join(pack, 'web'));
  fs.renameSync(path.join(pack, 'shop-cart.min.js'), path.join(pack, 'web', 'shop-cart.min.js'));
  exec('zip', ['-q', '-r', path.join(dir, 'weekend-apps.zip'), '.'], { cwd: pack });
}

async function main() {
  delete process.env.ELECTRON_RUN_AS_NODE;
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'decompilator-preview-'));
  const downloads = path.join(sandbox, 'downloads');
  buildSamples(downloads, path.join(sandbox, 'work'));

  const settings = path.join(sandbox, 'ud', 'User', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({
    'breadcrumbs.enabled': false,
    'chat.disableAIFeatures': true,
    'editor.fontFamily': "'JetBrains Mono', monospace",
    'editor.minimap.enabled': false,
    'explorer.compactFolders': false,
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'window.commandCenter': false,
    'window.menuStyle': 'custom',
    'window.titleBarStyle': 'custom',
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.layoutControl.enabled': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
  }));

  // A computer without any of the tools: VS Code sees none of the runner's own Java, .NET or 7-Zip.
  const bin = path.join(sandbox, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['xdotool', 'import']) fs.symlinkSync(execFileSync('which', [name], { encoding: 'utf8' }).trim(), path.join(bin, name));
  const bare = { PATH: bin, JAVA_HOME: undefined, DOTNET_ROOT: undefined };

  try {
    await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'suite.cjs'),
      launchArgs: [downloads, '--user-data-dir', path.join(sandbox, 'ud'), '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--force-disable-user-env', '--disable-gpu', '--force-device-scale-factor=2'],
      extensionTestsEnv: { ...bare, PREVIEW_OUT: out, PREVIEW_SIZE: JSON.stringify(SIZE), PREVIEW_TOOLS: path.join(sandbox, 'ud', 'User', 'globalStorage', 'r-spring.decompilator', 'toolchain') },
    });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
  }

  // The animation: what VS Code shows for the file, the right-click, the source.
  const frame = (name) => path.join(out, `${name}.png`);
  exec('convert', ['-delay', '170', frame('1-before'), '-delay', '200', frame('2-menu'), '-delay', '480', frame('3-source'), '-resize', '1360x', '-dither', 'None', '-treedepth', '8', '-colors', '255', '-layers', 'Optimize', '-loop', '0', path.join(out, 'demo.gif')]);
  fs.copyFileSync(frame('4-deep'), path.join(out, 'deep.png'));
  fs.copyFileSync(frame('0-tools'), path.join(out, 'tools.png'));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
