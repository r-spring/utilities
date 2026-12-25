# Roadmap

What would improve GCP Account Switcher most, in order. Sizes are rough: S is a small change, M a feature with its own screens or states, L a project.

## Next: set up accounts without the terminal

1. **Add an account from the Accounts view (M).** You can now sign out of an account and remove it, but adding one still takes three `gcloud` commands. One button should ask for a name, open Google's sign-in, and let you pick a project.
2. **Manage profiles (M).** Create, rename, copy and delete a profile, and give it another account. Today a profile kept after its account was removed can only be reused from a terminal.
3. **A first-run guide (S).** Without `gcloud`, the status bar only says `gcloud?`. A short walkthrough should install it, sign in and make the first profile.
4. **Sign-in on remote machines (S).** Sign-in expects `gcloud` to open a browser on the same computer. Over SSH, in WSL or in a Dev Container the browser is somewhere else, and that has not been tested.

## Then: make a wrong switch harder

5. **Protected profiles (S).** Mark a profile as production: the status bar turns red while it is active, and switching to it asks first.
6. **A profile for each repository (M).** Remember which profile a folder uses and offer it when the folder opens. Google's own guide [suggests direnv](https://cloud.google.com/sdk/docs/configurations) for this, which needs setup in every shell.
7. **Terminals that are still open (S).** After a switch, offer to relaunch the terminals that keep the old account.

## Later

8. **Start without waiting for gcloud (M).** Each window starts by running `gcloud`, and one call takes about two and a half seconds on a Windows desktop. The profile list can be read straight from gcloud's configuration files.
9. **Service account impersonation (M).** Let a profile act as a service account without a key file, for teams that do not hand keys out.
10. **More to do in the Resources view (M).** Open a service's logs, copy the matching `gcloud` command, and filter by type or region.
11. **Kubernetes (M).** Switch the `kubectl` context together with the profile.
12. **Other languages (S).** Move the text into VS Code's translation files.

## Not planned

- **Storing passwords or tokens of its own.** Google's CLI keeps the sign-ins; the extension only copies the ADC files it has to.
- **Telemetry.**
- **Editing cloud resources.** The view lists and links. Google's Cloud Code and the Console do the rest.
