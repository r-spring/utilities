# Roadmap

What would improve GCP Account Switcher most, in order. Sizes are rough: S is a small change, M a feature with its own screens or states, L a project.

Done, all without the terminal: adding an account, signing out of one and removing one, and renaming, copying and deleting a profile. Switching project moves the bill as well.

## Next: tie up the loose ends

1. **A first-run guide (S).** Without `gcloud`, the status bar only says `gcloud?`. A short walkthrough should help install it and then add the first account.
2. **Sign-in on remote machines (S).** Sign-in expects `gcloud` to open a browser on the same computer. Over SSH, in WSL or in a Dev Container the browser is somewhere else, and that has not been tested.

## Then: make a wrong switch harder

3. **Protected profiles (S).** Mark a profile as production: the status bar turns red while it is active, and switching to it asks first.
4. **A profile for each repository (M).** Remember which profile a folder uses and offer it when the folder opens. Google's own guide [suggests direnv](https://cloud.google.com/sdk/docs/configurations) for this, which needs setup in every shell.
5. **Terminals that are still open (S).** After a switch, offer to relaunch the terminals that keep the old account.

## Later

6. **Start without waiting for gcloud (M).** Each window starts by running `gcloud`, and one call takes about two and a half seconds on a Windows desktop. The profile list can be read straight from gcloud's configuration files.
7. **Service account impersonation (M).** Let a profile act as a service account without a key file, for teams that do not hand keys out.
8. **More to do in the Resources view (M).** Open a service's logs, copy the matching `gcloud` command, and filter by type or region.
9. **Kubernetes (M).** Switch the `kubectl` context together with the profile.
10. **Other languages (S).** Move the text into VS Code's translation files.

## Not planned

- **Storing passwords or tokens of its own.** Google's CLI keeps the sign-ins; the extension only copies the ADC files it has to.
- **Telemetry.**
- **Editing cloud resources.** The view lists and links. Google's Cloud Code and the Console do the rest.
