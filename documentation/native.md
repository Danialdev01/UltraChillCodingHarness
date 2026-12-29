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

Your computer decides which folders sync. When the server names a folder this computer has not approved, the app asks you once and shows the path. Until you agree, nothing in it is read or written. Git's settings and hooks (`.git/config`, `.git/hooks`) never come from the server, because they can run commands on your computer.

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

## Send work to the cloud

In a project on this computer, ask the agent to run something on a server: "run the tests on worker-1", or "on whichever server has room". The project must also exist in your cloud account, from the same Git repository. If none or more than one matches, the agent is told which there are.

- Your uncommitted changes go along. Files git ignores do not. Files that look like secrets and are not ignored are named first, and you decide.
- The work gets no more permission than the session that asked for it.
- You can close the laptop. The work goes on, and the session here continues with the result when the laptop is back.
- Changes come back as a branch. Nothing is merged by itself.

## Work from the cloud

Off until you turn it on, and only in the app on this computer: **Settings → Account → Work from the cloud**. Choose a project or all of them, what an agent may do, whether each task asks first, and how many may run at once. A permission ends after 30 days without use. The web shows these permissions and can remove them, not add them.

Then choose **New session → Run on → My computer** in the browser or on your phone. The computer asks **Run this on your computer?** and shows the project, the level and the size. A request nobody answers ends after 10 minutes. You follow and answer the session from the web. **Finish and bring changes back** ends it and puts its changes on a branch.

The tray menu shows what runs for the cloud, with **Stop all**.

The work happens in a separate copy of the project, but it is **not** a sandbox: its commands run as your user and can read your files. The conversation, with any code in it, is also kept on the cloud server.

## Move a session

A session can move between this computer and the cloud, for example before you close the laptop.

- **To the cloud:** choose **Move to the cloud…** in the session's menu, or **Move a session to the cloud…** in the tray menu. The tray opens the session on screen, or the last one you worked in.
- **To a computer:** choose **Move…** in the session's menu in the browser. The computer must allow work from the cloud, and always asks before it takes a session.

The conversation, commits and uncommitted changes go along. The dialog names the files git ignores and copies only those you tick. It asks before it sends more than 500 MB, or files that look like secrets. Pictures in earlier messages stay behind. The agent's next turn starts from a summary of the conversation. Only the person who started a session can move it this way.

**Only one copy can be worked in.** While the move runs, a line above the message box says how far it is:

| You see | What it means |
| --- | --- |
| **Stop the move** | Nothing has switched. The session stays here. |
| **Continue here** | This copy is closed, but the other side has not been asked to take over. You can go on here. |
| Neither | The other side may have taken over. UCCH asks until it answers. |
| **Make a copy here** | The other side does not answer, or knows nothing of the session any more. This starts a *new* session from the copy here. The other one may still exist. |
| **Open there** | Done. This copy stays, read-only. Settle it when you no longer need it. |

A read-only copy takes no messages. Its files are not locked: you can still change them in your editor, and those changes do not follow the session.

A move to the cloud leaves your project folder as it is. A session that comes to this computer works in its own copy of the project, never in your folder.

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

If this computer does not connect, open **Settings → Account → This computer** on the computer's own page and choose **Check connection**. It checks the server's name, certificate, answer, clock and live connection, then the version and the disk, and says what to do about the first problem. **Copy report** copies the result for whoever runs the server. It includes the server's address, and no project, file or folder.

For a lost computer, revoke its entry in **Desktop apps** and rotate any credentials accessible on that machine. A disconnected computer cannot receive a revocation until it reconnects.
