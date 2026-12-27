> **Deprecated (2026-12-27):** This legacy TypeScript VS Code extension (`decompilator/`, v0.6.x) is deprecated and superseded by [**Decompilator-RS (`../decompilator-rs`)**](../decompilator-rs/README.md) — a formally verified Rust 2024 rewrite (Kani + Verus proofs, zero-MCP CLI + `SKILL.md`, REA static analyzers, upgraded Protocol 2 Ghidra bridge with speed/RTTI recovery, and an optional thin VS Code adapter in `../decompilator-rs/vscode-client/`). This folder is kept as legacy reference only.

<p align="center">
<a href="https://robertspring.ca"><img src="https://img.shields.io/badge/robertspring.ca-5B5BD6?style=for-the-badge&logo=firefoxbrowser&logoColor=white" alt="My website: robertspring.ca"></a>
<a href="https://buymeacoffee.com/r.spring"><img src="https://img.shields.io/badge/Buy_me_a_beer-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a beer"></a>
<a href="https://ko-fi.com/rspring"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white" alt="Support me on Ko-fi"></a>
<a href="https://github.com/sponsors/r-spring"><img src="https://img.shields.io/badge/Sponsor_on_GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
<a href="https://github.com/r-spring/utilities"><img src="https://img.shields.io/badge/Star_this_repo-24292F?style=for-the-badge&logo=github&logoColor=white" alt="Star this repo"></a>
</p>

<p align="center">
  <img src="media/readme/banner.png" width="960" alt="Decompilator. Open the unopenable: right-click any file in VS Code to see what it is and read what is inside.">
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=r-spring.decompilator"><img src="https://vsmarketplacebadges.dev/version/r-spring.decompilator.svg?label=VS%20Code%20Marketplace&color=dc9c1f" alt="VS Code Marketplace version"></a>
  <a href="https://open-vsx.org/extension/r-spring/decompilator"><img src="https://img.shields.io/open-vsx/v/r-spring/decompilator?label=Open%20VSX&color=dc9c1f" alt="Open VSX version"></a>
  <a href="https://github.com/r-spring/utilities/actions/workflows/decompilator-ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/r-spring/utilities/decompilator-ci.yml?branch=main&label=tests" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

An app, an installer, a DLL, a minified script: your editor shows noise. Decompilator works out what the file really is, picks the right tool, and opens readable source in the same window.

<p align="center">
  <img src="media/readme/demo.gif" width="900" alt="A Java app that VS Code cannot show is right-clicked in the Explorer, Decompile is chosen, and its Java source opens">
</p>

<p align="center"><em>Decompilator in VS Code. The files in the pictures were made for them.</em></p>

## What it opens

| | You have | You get |
| :-: | --- | --- |
| 🤖 | **Android apps**: `.apk` `.aab` `.dex` | Java source, resources and a readable `AndroidManifest.xml` |
| ☕ | **Java**: `.jar` `.war` `.class` | Java source, opened at the main class |
| 🟣 | **.NET**: `.dll` `.exe`, single-file apps | A C# project, opened at `Main` |
| ⚙️ | **Programs** for Windows, Linux and macOS | C code for each function, with strings, imports and who calls whom |
| 🐍 | **Python**: `.pyc`, PyInstaller and py2exe programs | Python source, with the exact disassembly beside it |
| 🟨 | **JavaScript**: bundles, minified code, source maps | The original files when there is a source map, otherwise readable code, split into modules where the bundle allows it |
| ⚛️ | **Electron apps** and their installers | The app's own code, opened at its main script |
| 🧩 | **Browser and editor extensions**: `.crx` `.xpi` `.vsix` | The extension unpacked, its manifest opened |
| 📦 | **Installers and archives**: NSIS, Inno Setup, MSI, 7z, RAR, CAB, ISO, ZIP… | The files inside |
| 📱 | **React Native, Flutter and .NET mobile apps** | What each one leaves in the file: functions, strings, libraries, or C# |
| 🎮 | **Unity games** | The game's types and method signatures as C# |
| 🕸️ | **WebAssembly, Lua, Flash, AutoIt** and more | Source, scripts or readable pseudo-code |

It reads the file's contents, not its name, so a renamed or unlabelled file is no problem. [The full list](docs/FORMATS.md) says for each format which tool opens it, what comes back and what does not.

## Install

Search for **Decompilator** in the Extensions view, or install it from a store page:

- [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=r-spring.decompilator), for VS Code
- [Open VSX](https://open-vsx.org/extension/r-spring/decompilator), for VSCodium and other editors that use it

From a terminal:

```
code --install-extension r-spring.decompilator
```

It needs VS Code 1.120 or later and runs on Windows, macOS and Linux.

## Choose your tools

ZIP files, browser extensions, Electron apps, JavaScript, React Native and Flutter are read by Decompilator itself, with nothing to install. For the rest it uses well-known free tools, and one page shows them all. It is the first step of the **Get started** page that opens after installing, and the command **Decompilator: Manage Tools** at any time:

<p align="center">
  <img src="media/readme/tools.png" width="900" alt="The tools page asks What do you want to open? Each kind of file has a tick box, what you get, what works without it, the tools for it and their size. The bar at the bottom adds up the download and has one Install button.">
</p>

- **Tick what you want to open.** A recommended set is ticked for you. Nothing is fine too: Decompilator then asks when a file needs a tool.
- **See what you get before you press Install.** For each tool: what it does, who made it, its size, licence, exact address and checksum, and what still works without it.
- **Every download is checked** against the exact size and SHA-256 written into the extension. A file that differs is deleted and never run, and no setting turns that off.
- **What you already have is used first.** Java, Ghidra, 7-Zip and most others are found where you installed them, or where a setting points.
- **Easy to undo.** Everything stays in one folder, without admin rights or changes to your `PATH`, and the same page removes one tool or all of them.

| To open | Tools | Download |
| --- | --- | --: |
| Android and Java | [JADX](https://github.com/skylot/jadx), [Vineflower](https://github.com/Vineflower/vineflower), [CFR](https://github.com/leibnitz27/cfr), and Java if you have none | up to 122 MB |
| .NET | [ILSpy](https://github.com/icsharpcode/ILSpy) | 9 MB |
| Windows, Linux and macOS programs | [Ghidra](https://github.com/NationalSecurityAgency/ghidra), and a Java development kit if you have none | up to 678 MB |
| Installers and archives | [7-Zip](https://www.7-zip.org), [innounp](https://github.com/jrathlev/InnoUnpacker-Windows-GUI), [innoextract](https://constexpr.org/innoextract/), [lessmsi](https://github.com/activescott/lessmsi), [UPX](https://upx.github.io) | 5 MB |
| Python | [pycdc](https://github.com/zrax/pycdc) | 0.4 MB |
| WebAssembly | [WABT](https://github.com/WebAssembly/wabt) | 5 MB |

Sizes are for Windows. [Tools, commands and settings](docs/REFERENCE.md) has the details, and [the licence list](docs/THIRD_PARTY_LICENSES.md) names every tool with its source.

## Use

Right-click a file in the Explorer and choose:

| Command | What it does |
| --- | --- |
| **Decompile** | Opens the file with the best tool for it. If that one fails, the next is tried, and you are told why. |
| **Decompile Deeply** | Keeps going: an installer holds an app, the app holds a library, and each layer is opened in turn. |
| **Decompile With…** | Lets you pick the tool. |
| **Identify File Format** | Says what the file is and which tools could open it. Runs nothing. |

<p align="center">
  <img src="media/readme/deep.png" width="900" alt="Decompile Deeply on one archive: the Decompilator view lists a Java app, a .NET library, a Python module and a JavaScript bundle found inside, each decompiled, and one of them is open in the editor">
</p>

<p align="center"><em>One archive, opened with Decompile Deeply: Java, C#, Python and TypeScript came out of it.</em></p>

Results stay in the **Decompilator** view in the Explorer, so the same file opens at once the next time. To search one with VS Code's own search, choose **Add to Workspace** on it.

## Safe by design

- **Your files stay on your computer.** Nothing is uploaded and there is no telemetry. The only network use is fetching those tools.
- **The file you open is never run.** It is read as data. The one piece of code from a file that has to run, an obfuscated script's own string decoder, runs in a sealed sandbox without files, network or access to VS Code.
- **No outside tool runs without your yes**, and nothing runs in Restricted Mode.
- **Hostile archives are expected.** Unpacking has limits on size, count and compression ratio, and nothing is written outside the result folder.

## Use it from an AI agent

Agents in VS Code chat can identify, decompile, read and search files with Decompilator, and VS Code asks before each call that reads a file. For Claude Code, Codex and other tools there is an MCP server that reads only the folders you allow and never uses the network: run **Decompilator: Copy MCP Server Setup**. [How it works](docs/AI_AGENTS.md).

## Good to know

- **Comments and formatting do not come back**, and names only when the file still holds them. A Windows program without symbols gives readable logic with placeholder names.
- **Some protection holds.** Code that a protector turned into its own bytecode, and App Store apps encrypted by Apple, cannot be read; Decompilator says so instead of showing noise.
- **Large native programs take minutes** the first time. The analysis is kept, so the next visit is quick.
- **Check that you may.** Use it on your own files, open source, or software whose licence or law lets you look inside.

## Help and source

Something does not open, or opens wrong? [Report it](https://github.com/r-spring/utilities/issues) with the text of **Identify File Format**. To build or change it, see [DEVELOPMENT.md](docs/DEVELOPMENT.md); what changed in each version is in the [changelog](CHANGELOG.md).

MIT licensed. It began as a rewrite of [tintinweb/vscode-decompiler](https://github.com/tintinweb/vscode-decompiler) and stands on the work of the people behind the tools above.
