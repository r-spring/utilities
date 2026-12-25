<p align="center">
<a href="https://robertspring.ca"><img src="https://img.shields.io/badge/robertspring.ca-5B5BD6?style=for-the-badge&logo=firefoxbrowser&logoColor=white" alt="My website: robertspring.ca"></a>
<a href="https://buymeacoffee.com/r.spring"><img src="https://img.shields.io/badge/Buy_me_a_beer-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a beer"></a>
<a href="https://ko-fi.com/rspring"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white" alt="Support me on Ko-fi"></a>
<a href="https://github.com/sponsors/r-spring"><img src="https://img.shields.io/badge/Sponsor_on_GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
<a href="https://github.com/r-spring/utilities"><img src="https://img.shields.io/badge/Star_this_repo-24292F?style=for-the-badge&logo=github&logoColor=white" alt="Star this repo"></a>
</p>

<p align="center">
  <img src="media/icon.png" width="96" height="96" alt="">
</p>

<h1 align="center">multidrive</h1>

<p align="center">
  All your Google Drives in one connector for your AI assistant.
</p>

<p align="center">
  <a href="https://github.com/r-spring/utilities/actions/workflows/multidrive-ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/r-spring/utilities/multidrive-ci.yml?branch=main&label=tests" alt="Tests"></a>
  <img src="https://img.shields.io/badge/python-3.10%2B-blue" alt="Python 3.10 or later">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

![One search for a budget, answered with a single list that mixes files from the work, personal and club accounts, newest first](media/preview.png)

*An illustration of one search across three accounts. The files are made up.*

You know the file exists. You don't know which Google account it is in.

multidrive is an [MCP](https://modelcontextprotocol.io) server that connects all your Drive accounts to your AI assistant. Sign in to each account once. After that, one question searches every Drive, shared drives included, and returns one list, newest first. It works with Claude Code, Claude Desktop, Codex and other MCP clients.

It is an independent project. It is not made by, or affiliated with, Google.

## What it does

- **Searches every account at once.** Use plain words or Drive's own search syntax, and filter by file type or date.
- **Reads the contents.** It gives your assistant the text of Google Docs, Sheets and Slides, Excel files, PDFs and text files.
- **Downloads and browses.** It saves local copies and lists folders and shared drives.
- **Keeps accounts separate.** If one sign-in expires, the others keep working, and the answer says which account to fix.
- **Edits only where you allow it.** Writing is off until you turn it on, one account at a time.

## What it can and cannot do

Every account starts read-only, and Google enforces that: the sign-in asks only for `drive.readonly`. If you turn writing on for an account, your assistant gets three more tools:

| Tool | What it does | What protects you |
|---|---|---|
| `drive_upload` | Adds a new file to a folder | Never overwrites. Refuses a name that is already there |
| `drive_replace` | Puts new content into an existing Word, Excel, PDF or text file | Refuses if someone changed the file since it was read. Saves the old content on your computer first |
| `drive_doc_replace_text` | Replaces exact text in a Google Doc | Refuses unless the text appears exactly as many times as expected |

It has no way to delete, trash, share, copy, move or rename anything. The code allows only a fixed list of Drive requests, and the tests check that list. Google's permission screen for writing is broader and does mention deleting, because Google has no narrower permission for editing files you already have.

The write tools are tested against a fake Google, so try them on a file that doesn't matter first.

## Install

You need Python 3.10 or later. With [pipx](https://pipx.pypa.io):

```
pipx install "git+https://github.com/r-spring/utilities#subdirectory=multidrive"
```

Or with [uv](https://docs.astral.sh/uv/):

```
uv tool install "git+https://github.com/r-spring/utilities#subdirectory=multidrive"
```

## Set up

### 1. Create a Google sign-in for yourself

multidrive has no shared Google app, so nobody else sits between you and your files. You create your own in the [Google Cloud console](https://console.cloud.google.com). You do this once, for all accounts.

1. Create a project and enable the **Google Drive API**. Enable the **Google Docs API** too if you want to edit Google Docs.
2. Under **Google Auth Platform > Audience**, choose **External** and add each of your addresses as a test user.
3. Under **Clients**, create a client of type **Desktop app** and download its JSON file.

Then give that file to multidrive:

```
multidrive auth configure --client-secrets client.json --audience external
```

Already using [multigmail](https://github.com/r-spring/utilities/tree/main/multigmail)? Enable the Drive API in the same project, then reuse its client:

```
multidrive auth configure --import-multigmail
```

> **Signed out every week?** While the Google app is in *Testing*, Google [ends each sign-in after seven days](https://developers.google.com/identity/protocols/oauth2#expiration). Publishing the app (**Audience > Publish app**) removes that limit. Sign in again once afterwards. Google may warn that the app is unverified: it is your own app.

### 2. Connect each account

```
multidrive auth add --alias work --email you@company.example
multidrive auth add --alias personal --email you@gmail.example
multidrive status
```

The alias is the short name you and your assistant will use. To let your assistant write to one account, sign in to it again with `--write`:

```
multidrive auth add --alias work --email you@company.example --reauth --write
```

Run the same command without `--write` to go back to read-only.

### 3. Add it to your assistant

Claude Code:

```
claude mcp add --scope user multidrive -- multidrive serve
```

Codex:

```
codex mcp add multidrive -- multidrive serve
```

Claude Desktop and other clients that use a JSON file:

```json
{
  "mcpServers": {
    "multidrive": { "command": "multidrive", "args": ["serve"] }
  }
}
```

Now ask something like *"Where is the budget? Look in all my Drives."*

If you run several assistants at once, they can [share one server](docs/REFERENCE.md#one-shared-server-for-every-client).

## Privacy and safety

- **Your files go from Google to your computer, and then to the assistant you connect.** multidrive has no server and collects nothing. What your assistant does with the text is up to its provider.
- **Sign-ins are encrypted on disk**, in files only your user account can open. By default the key is kept in the same folder, so this does not protect against someone who can already use your account. To keep the key elsewhere, set [`MULTIDRIVE_MASTER_KEY` or `MULTIDRIVE_PASSPHRASE`](docs/REFERENCE.md#environment).
- **A document can contain instructions meant to trick an assistant.** Turn writing on only where you need it, and keep your assistant's approval prompts on for the three write tools. Setting `MULTIDRIVE_WRITE=off` turns them all off at once.

## More

- [Reference](docs/REFERENCE.md): every tool, setting and limit, the write rules in full, and Google Workspace domains
- [multigmail](https://github.com/r-spring/utilities/tree/main/multigmail): the same idea for Gmail, and the project this one grew from
- [Report a problem](https://github.com/r-spring/utilities/issues). Leave out file contents, addresses and sign-in files.

## Development

```
pip install -e ".[dev]"
pytest -q
ruff check src tests
```

The tests use a fake Google and never touch the network. [CLAUDE.md](CLAUDE.md) lists the rules a change must keep.

## License

[MIT](LICENSE). PDF text comes from [PyMuPDF](https://pymupdf.readthedocs.io), a separate package that pip installs alongside. It is licensed under the AGPL, or commercially from Artifex, which matters if you redistribute the two together.
