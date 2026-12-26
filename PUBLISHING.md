# Publishing an extension

1. Raise the version in the extension's `package.json`, add its section to `CHANGELOG.md`, and push to `main`. The extension's release workflow makes a GitHub release named `<folder>-v<version>` that holds the `.vsix` file and a `SHA256SUMS` file.
2. Send that release to both stores:

```
gh workflow run publish.yml -R r-spring/extension-publisher -f repo=utilities -f tag=<folder>-v<version>
gh run watch -R r-spring/extension-publisher
```

The workflow downloads the VSIX, checks it against `SHA256SUMS`, and publishes it to Open VSX and the VS Code Marketplace. A version a store already has is skipped there, so a second run is safe.

## Publishing from this repository instead

This repository has its own `publish.yml`, which does the same job. It does not work until the setup below is done, once, for every extension. After that, step 2 becomes:

```
gh workflow run publish.yml -R r-spring/utilities -f app=<folder> -f version=<version>
gh run watch -R r-spring/utilities
```

- **VS Code Marketplace:** on the [publisher page](https://marketplace.visualstudio.com/manage/publishers/r-spring), under **Trusted Publishing**, create a policy with repository owner `r-spring`, repository `utilities`, workflow `publish.yml`, and no environment. No token is stored.
- **Open VSX:** create an access token under [Settings > Access Tokens](https://open-vsx.org/user-settings/tokens) and store it as this repository's secret: `gh secret set OVSX_PAT -R r-spring/utilities`, then paste the token. GitHub never shows a secret again.

Open VSX uses a token here because its trusted publishing is tied to one extension that already exists, and it refuses a first version without a token.

## If a store job fails

- Marketplace `401 ... could not be exchanged for the specified publisher`: the Trusted Publishing policy is missing or names another repository or workflow file.
- Open VSX `Invalid access token`: the token was revoked. Make a new one and set the secret again.
