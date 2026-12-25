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

<h1 align="center">multigmail</h1>

<p align="center">
  All your Gmail accounts in one connector for your AI assistant.
</p>

<p align="center">
  <a href="https://github.com/r-spring/utilities/actions/workflows/multigmail-ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/r-spring/utilities/multigmail-ci.yml?branch=main&label=tests" alt="Tests"></a>
  <img src="https://img.shields.io/badge/python-3.10%2B-blue" alt="Python 3.10 or later">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

![One search for this month's invoices, answered with a single list that mixes results from the work, personal and studio accounts, newest first](media/preview.png)

*An illustration of one search across three accounts. The messages are made up.*

Most Gmail connectors sign in to one account. If you have a work address, a personal one and a shared one, your assistant sees a third of your mail.

multigmail is an [MCP](https://modelcontextprotocol.io) server that connects them all. Sign in to each account once. After that, one question searches every inbox and returns one list, newest first. It works with Claude Code, Claude Desktop, Codex and other MCP clients, and it has a command line of its own.

It is an independent project. It is not made by, or affiliated with, Google.

## What it does

- **Searches every account at once.** It uses normal Gmail search (`from:`, `has:attachment`, `newer_than:7d`) and labels each result with its account.
- **Reads messages, threads and attachments.**
- **Keeps accounts separate.** If one sign-in expires, the others keep working, and the answer says which account to fix.
- **Checks who signed in.** If you pick the wrong account in the browser, nothing is saved.
- **Does more only if you allow it.** Drafts, labels, filters, contacts and sending are each off until you turn them on, one account at a time.

## What it can and cannot do

Every account starts read-only.

| You turn on | Your assistant can then |
|---|---|
| *nothing* | Search and read mail |
| `--drafts` | Save drafts, with attachments, for you to review |
| `--manage` | Do the above, and archive, mark as read, star, label, and manage label filters |
| `--contacts` | Search your Google Contacts, read-only |
| `auth send ALIAS --on` | Send a draft that is already saved |

It has no way to delete mail, move it to trash or spam, create a forwarding filter, or write and send a message in one step. The code allows only a fixed list of Gmail requests, and the tests check that list. Google's own permission screens are broader than this, because Google has no "drafts only" permission.

## Install

You need Python 3.10 or later. With [pipx](https://pipx.pypa.io):

```
pipx install "git+https://github.com/r-spring/utilities#subdirectory=multigmail"
```

Or with [uv](https://docs.astral.sh/uv/):

```
uv tool install "git+https://github.com/r-spring/utilities#subdirectory=multigmail"
```

## Set up

### 1. Create a Google sign-in for yourself

multigmail has no shared Google app, so nobody else sits between you and your mail. You create your own in the [Google Cloud console](https://console.cloud.google.com). You do this once, for all accounts.

1. Create a project and enable the **Gmail API**. Enable the **People API** too if you want contacts.
2. Under **Google Auth Platform > Audience**, choose **External** and add each of your addresses as a test user.
3. Under **Clients**, create a client of type **Desktop app** and download its JSON file.

Then give that file to multigmail:

```
multigmail auth configure --client-secrets client.json --audience external
```

> **Signed out every week?** While the Google app is in *Testing*, Google [ends each sign-in after seven days](https://developers.google.com/identity/protocols/oauth2#expiration). Publishing the app (**Audience > Publish app**) removes that limit. Sign in again once afterwards. Google may warn that the app is unverified: it is your own app.

### 2. Connect each account

```
multigmail auth add --alias work --email you@company.example
multigmail auth add --alias personal --email you@gmail.example
multigmail auth test
```

The alias is the short name you and your assistant will use. To allow more later, sign in again with the flags you want:

```
multigmail auth add --alias personal --email you@gmail.example --reauth --manage --contacts
```

### 3. Add it to your assistant

Claude Code:

```
claude mcp add --scope user multigmail -- multigmail serve
```

Codex:

```
codex mcp add multigmail -- multigmail serve
```

Claude Desktop and other clients that use a JSON file:

```json
{
  "mcpServers": {
    "multigmail": { "command": "multigmail", "args": ["serve"] }
  }
}
```

Now ask something like *"Find this month's invoices in all my inboxes."*

If you run several assistants at once, they can [share one server](docs/REFERENCE.md#one-shared-server-for-every-client).

## From the command line

```
multigmail search "from:billing newer_than:30d"
multigmail search "invoice" -a work -a personal --json
multigmail read work:18f2a1b3c4d5e6f7 --thread
```

## Privacy and safety

- **Your mail goes from Google to your computer, and then to the assistant you connect.** multigmail has no server and collects nothing. What your assistant does with the text is up to its provider.
- **Sign-ins are encrypted on disk**, in files only your user account can open. By default the key is kept in the same folder, so this does not protect against someone who can already use your account. To keep the key elsewhere, set [`MULTIGMAIL_MASTER_KEY` or `MULTIGMAIL_PASSPHRASE`](docs/REFERENCE.md#environment).
- **An email can contain instructions meant to trick an assistant.** That is why sending is off by default and only you can turn it on, in a terminal. Keep your assistant's approval prompt on for `gmail_send_draft`.

## More

- [Reference](docs/REFERENCE.md): every tool, setting and limit, Google Workspace domains, and moving to another computer
- [multidrive](https://github.com/r-spring/utilities/tree/main/multidrive): the same idea for Google Drive
- [Report a problem](https://github.com/r-spring/utilities/issues). Leave out email text, addresses and sign-in files.

## Development

```
pip install -e ".[dev]"
pytest -q
ruff check src tests
```

The tests use a fake Google and never touch the network. [CLAUDE.md](CLAUDE.md) lists the rules a change must keep.

## License

[MIT](LICENSE)
