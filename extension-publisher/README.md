<p align="center">
<a href="https://robertspring.ca"><img src="https://img.shields.io/badge/robertspring.ca-5B5BD6?style=for-the-badge&logo=firefoxbrowser&logoColor=white" alt="My website: robertspring.ca"></a>
<a href="https://buymeacoffee.com/r.spring"><img src="https://img.shields.io/badge/Buy_me_a_beer-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a beer"></a>
<a href="https://ko-fi.com/rspring"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white" alt="Support me on Ko-fi"></a>
<a href="https://github.com/sponsors/r-spring"><img src="https://img.shields.io/badge/Sponsor_on_GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
<a href="https://github.com/r-spring/extension-publisher"><img src="https://img.shields.io/badge/Star_this_repo-24292F?style=for-the-badge&logo=github&logoColor=white" alt="Star this repo"></a>
</p>

# extension-publisher

Publishes any `r-spring` VS Code extension to Open VSX and the VS Code Marketplace from one place, so an extension's own repository needs no store setup and nobody has to sign in to a store to release.

## Publish a version

1. The extension's repository makes a GitHub release `v<version>` that holds one `.vsix` file and a `SHA256SUMS` file. The repository must be public.
2. Run:

```
gh workflow run publish.yml -R r-spring/extension-publisher -f repo=<repository> -f tag=v<version>
gh run watch -R r-spring/extension-publisher
```

The workflow downloads the VSIX, checks it against `SHA256SUMS`, and publishes it to both stores. A version a store already has is skipped there, so a second run is safe.

## One-time setup

Done once for this repository. It covers every extension, old and new.

- **VS Code Marketplace:** on the [publisher page](https://marketplace.visualstudio.com/manage/publishers/r-spring), under **Trusted Publishing**, create a policy with repository owner `r-spring`, repository `extension-publisher`, workflow `publish.yml`, and no environment. No token is stored.
- **Open VSX:** create an access token under [Settings > Access Tokens](https://open-vsx.org/user-settings/tokens) and store it as this repository's secret: `gh secret set OVSX_PAT -R r-spring/extension-publisher`, then paste the token. GitHub never shows a secret again, so nothing on this computer can read it back.

Open VSX uses a token here because its trusted publishing is tied to one extension that already exists, and it refuses a first version without a token.

## If a store job fails

- Marketplace `401 ... could not be exchanged for the specified publisher`: the Trusted Publishing policy is missing or names another repository or workflow file.
- Open VSX `Invalid access token`: the token was revoked. Make a new one and set the secret again.
