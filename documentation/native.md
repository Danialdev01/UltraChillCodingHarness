# UCCH Native

Download UCCH from **/download** on your UCCH server. The desktop app runs a local copy of the workspace interface. Your computer must stay awake for work running on it.

## Install and sign in

On Windows, open the per-user installer. Check the publisher before you accept it. On Linux, save the AppImage in a permanent location and make it executable.

```sh
chmod +x UCCH-linux-x64.AppImage
./UCCH-linux-x64.AppImage
```

On Arch Linux, use the script in a checkout instead. It installs for your user, adds UCCH to the app menu, and installs FUSE 2 if it is missing:

```sh
bash scripts/arch.sh install
bash scripts/arch.sh uninstall           # keeps your projects and settings
bash scripts/arch.sh uninstall --purge   # deletes them too, after asking
```

If no release is published, `install` builds the app from source. Run `install` again to update a source build.

On the first start, enter your **server URL**: the address you open UCCH at in a browser, such as `https://ucch.example.com`. The app checks that a UCCH server answers there. Plain `http://` works only for a server on your own network. An app that was already signed in keeps its server and is not asked.

Then sign in to your UCCH account in the window, as you do in a browser. There is no separate local account. The first account to sign in owns the projects on this computer, and signing in also links the computer to that account. Check **Settings → Account → Desktop apps** to see linked devices, rename a computer or sign it out. A computer signed out there is not linked again until you choose **Link this computer** in the tray menu.

The sidebar lists your cloud projects and the projects on this computer together. Use **+** beside either to start a session. Use the dashboard’s **All**, **Local** and **Cloud** filters to narrow the list. In **New project**, choose **This device**, then open an existing folder, create an empty folder, enter a GitHub repository as `owner/repository`, or paste an HTTPS or SSH Git URL. Clones use local Git authentication. For a new folder or clone, select its parent directory.

Open **Settings → AI providers** from a local project. Sign in separately to Claude Code, Codex and Antigravity on the device. Install the Antigravity CLI (`agy`) on the device’s PATH before starting UCCH. Local CLI sessions use their own profiles, including for subagents. The native agent loop uses the cloud account’s OpenRouter and AnonRouter keys. Prompts and relevant context go through the cloud even with file sync disabled. Tools run locally.

File sync is optional. Select a cloud workspace during creation or in the project’s device settings. Review what the workspace will receive before enabling it. Stopping sync leaves both copies in place.

- **Offline:** after the first sign-in, projects on this computer open without a connection. Cloud projects show as unavailable.
- **Log out:** this hides the projects on this computer until their owner signs in again. The files stay where they are.
- **Change server:** choose **Change server…** in the tray menu, or on the page shown when the server cannot be reached. After you confirm, you are signed out and this computer is unlinked from the old server. Local projects stay in place, and belong to the first account that signs in on the new server. File sync with the old server stops.
- **In a browser:** the website does not list the projects on your computers. Inside the app, the cloud page receives their names and session titles, not their files.

To build the Linux app from source instead, run `bash scripts/desktop/build-linux.sh` in a checkout. That build does not update itself: pull and run the script again.

## Choose where to work

- **Cloud** keeps the working copy and runs on the server. Use it when you need a session to continue after you close your laptop.
- **Native** uses files on your computer. Make a backup or commit your existing work before giving an agent access. Treat agent commands as commands run by your own user.
- **Sync** is intended for work that can move between your computer and the server. Only enable it for files you can share with the workspace. Verify that changes arrived on the other machine before removing a local copy.

Desktop features depend on the installed build. See the [implementation checklist](plan/plan14.md#implementation-checklist) for features still in development. Keep an independent backup of local work. Signing out a device does not back up its files.

## Import a project to the cloud

Open a project on this computer, then choose **Manage → Git → Import to cloud**. Connect a Git account to your cloud account first, under **Settings → Git Provider**.

Choose the Git provider, owner and repository name, and a project name. A project key is optional. UCCH then:

1. Creates an empty repository. If the name is taken, nothing has changed yet: choose another name.
2. Starts Git in the folder if needed, and commits every file that `.gitignore` does not exclude. You see the list first, and files that look like secrets need your agreement.
3. Uploads the commits, branches and tags to the cloud, which pushes them without force. Branches of UCCH sessions (`ucch/…`) are not included.
4. Points the project's `origin` at the new repository. If there was another remote, you confirm replacing it first. The history is kept.
5. Clones the repository as a new cloud project.

Your project stays on this computer. The two share the repository but do not synchronise: push and pull to move work between them. If a step fails, choose **Try again** to go on from it. Closing UCCH during an import forgets its progress; delete the unfinished repository or choose another name.

Projects that use Git LFS or run in WSL cannot be imported yet. All earlier commits are uploaded, so check them for secrets.

## Updates and recovery

Choose **Check updates** in the account menu at the bottom of the sidebar. It says whether UCCH is up to date. If it is not, the update downloads and installs by itself, and the menu and the account bar show its progress. An update you ask for waits only for running agents, and the window reloads when it is in. If the desktop shell itself changed, choose **Restart to update** when it appears, or quit UCCH later: the update installs then.

The app also checks every 15 minutes, and installs those updates in an idle period. **Check for updates** in the tray menu does the same as the button. A build from source cannot update itself. If the new application fails its health check, the updater attempts to restore the previous version.

If startup repeatedly fails, quit UCCH from the tray and preserve the entire application data directory before reinstalling. Keep the database and its backups together. Never send the keys directory or cached credentials in a support request.

For a lost computer, revoke its entry in **Desktop apps** and rotate any credentials accessible on that machine. A disconnected computer cannot receive a revocation until it reconnects.
