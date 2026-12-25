<p align="center">
<a href="https://robertspring.ca"><img src="https://img.shields.io/badge/robertspring.ca-5B5BD6?style=for-the-badge&logo=firefoxbrowser&logoColor=white" alt="My website: robertspring.ca"></a>
<a href="https://buymeacoffee.com/r.spring"><img src="https://img.shields.io/badge/Buy_me_a_beer-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a beer"></a>
<a href="https://ko-fi.com/rspring"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white" alt="Support me on Ko-fi"></a>
<a href="https://github.com/sponsors/r-spring"><img src="https://img.shields.io/badge/Sponsor_on_GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
<a href="https://github.com/r-spring/utilities"><img src="https://img.shields.io/badge/Star_this_repo-24292F?style=for-the-badge&logo=github&logoColor=white" alt="Star this repo"></a>
</p>

<p align="center">
  <img src="media/banner.png" width="900" alt="GCP Account Switcher: the button Google forgot. Pick an account in VS Code, and gcloud, your code and the project all follow it.">
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=r-spring.gcp-account-switcher"><img src="https://vsmarketplacebadges.dev/version/r-spring.gcp-account-switcher.svg?label=VS%20Code%20Marketplace" alt="VS Code Marketplace version"></a>
  <a href="https://open-vsx.org/extension/r-spring/gcp-account-switcher"><img src="https://img.shields.io/open-vsx/v/r-spring/gcp-account-switcher?label=Open%20VSX" alt="Open VSX version"></a>
  <a href="https://github.com/r-spring/utilities/actions/workflows/gcp-account-switcher-test.yml"><img src="https://img.shields.io/github/actions/workflow/status/r-spring/utilities/gcp-account-switcher-test.yml?branch=main&label=tests" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

Google, in its infinite wisdom, never thought that something like this might be useful to its users. So someone had to make it.

<p align="center">
  <img src="media/demo.gif" width="900" alt="In VS Code, a click on the cloud in the status bar opens a menu with three accounts. Picking the account called personal changes the account, the project and the list of resources.">
</p>

<p align="center"><em>Click, pick, done. That's the whole show. (Every account and project in the pictures is made up.)</em></p>

## What it does

It puts a button in VS Code that shows which Google Cloud account you're using. Click it, pick another one, and everything follows: the `gcloud` command, the code you run from VS Code's terminal, and the project they work on.

You sign in to each account once. After that: no browser, no password, no ritual.

## What it's for

It's for anyone with more than one Google Cloud account. Work and personal. Four clients. Or a test account, for the experiments you'd rather not run in production.

Without it, the day goes like this:

1. You switch `gcloud` to the client's account. One command. So far, so civilized.
2. You run your script. It's still signed in as you.
3. You find out from an error message, if you're lucky. If you're not, you find out from the invoice.
4. You sign in again, in the browser, so that your code catches up. After lunch you do it all over again, in the other direction.

That's because Google's tools keep two sign-ins on your computer: one for the commands you type, and one for the programs you run. `gcloud` remembers as many of the first kind as you like. Of the second kind, it keeps [exactly one](https://cloud.google.com/docs/authentication/application-default-credentials).

This extension keeps one for every account, and always switches both together. That's the trick. There is no second trick.

## What else it does

- **Adds an account without the homework.** Press **+**, give it a name, sign in on Google's page, pick a project. No commands to look up, because you were going to look them up every single time.
- **Tells you which sign-ins have expired**, before your deploy does.
- **Repairs those, and only those.** It also checks that you picked the right account in the browser, because Google's list is long and they're all you.
- **Keeps the list tidy.** Every name in it is a profile: one account, one project. Need the same account on another project? Copy the profile, with no second sign-in. Give `test-2-final` a proper name. Or delete it, and we'll never speak of it again.
- **Moves the bill along.** Some Google APIs charge whichever project your sign-in names, and that isn't always the one you're working in. Switch project here and both move. `gcloud` moves one, and leaves you a warning about the other.
- **Signs out properly.** Sign out of an account, or remove it altogether. It says what will be deleted before it deletes anything.
- **Shows what's in the project**, from the Cloud Run services to the bucket nobody admits to creating. Click one to open it in the Cloud Console.
- **Keeps up.** Switch in a terminal or in another window, and the button follows.

## Install

Search for **GCP Account Switcher** in the Extensions view, or get it from a store:

- [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=r-spring.gcp-account-switcher), for VS Code
- [Open VSX](https://open-vsx.org/extension/r-spring/gcp-account-switcher), for VSCodium, Cursor, Windsurf and other editors that use it

From a terminal:

```
code --install-extension r-spring.gcp-account-switcher
```

It runs on Windows, macOS and Linux, and needs VS Code 1.90 or later and Google's own [`gcloud`](https://cloud.google.com/sdk/docs/install). They did think of that one.

## Set it up

1. Click the cloud in the bar on the left.
2. Press **+** next to **Accounts** and give your account a name: `work`, `personal`, `client-who-pays-late`.
3. Sign in on Google's page, then pick a project.

Repeat for each account, and you're done. From now on, you click the cloud at the bottom.

Already have gcloud configurations? They're in the list by themselves. If one says **Sign in needed**, click it once.

<p align="center">
  <img src="media/preview.png" width="900" alt="The GCP sidebar in VS Code: three accounts, each with the state of its sign-ins and buttons to sign in, sign out and remove, above a list of everything in the project.">
</p>

## Use it

| To do this | Do this |
| --- | --- |
| Switch account | Click the cloud in the status bar |
| Switch project, same account | Click the project next to it |
| Add an account | Press **+** on the Accounts view |
| Test every account now | Press the refresh button there |
| Repair everything that expired | Press the sign-in button there |
| Sign out of an account, or remove it | Use the buttons on its row |
| Rename, copy or delete a profile | Open the account and use the buttons on the profile's row |
| Open something in the Cloud Console | Click it in the Resources view |

It's all in the Command Palette too, under **GCP**. [The manual](MANUAL.md) has the rest: switching just one window, your own keys for it, every setting, and exactly what signing out deletes.

## Can you trust it?

A fair question for something that sits between you and your cloud bill.

- **It never sees your password.** You sign in on Google's page, in your own browser, through Google's own `gcloud`.
- **Your sign-ins stay on your computer**, next to the ones `gcloud` already keeps there.
- **It reports to nobody.** There is no telemetry. The only request it makes itself goes to Google, to ask whose sign-in a file holds, so that it never mixes up two accounts.
- **You can check.** [The code](https://github.com/r-spring/utilities/tree/main/gcp-account-switcher) is open, and the manual lists [what it reads, writes and sends](MANUAL.md#what-it-reads-writes-and-sends).

## The small print

- A terminal that's already open keeps its old account. VS Code can't reach into a running shell, so it marks the terminal for a relaunch instead.
- Some organizations make everyone sign in again every few hours. That's your administrator, and no extension can talk them out of it.
- This is an independent project. Google didn't make it and isn't affiliated with it, which is rather the point.

[What's new](CHANGELOG.md) · [What's next](ROADMAP.md) · [The manual](MANUAL.md) · [Bugs and ideas](https://github.com/r-spring/utilities/issues) · [MIT license](LICENSE)
