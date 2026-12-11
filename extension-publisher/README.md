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
