# UCCH Native

Download UCCH from **/download** on your UCCH server. The app shows your cloud account in a window of its own: the same projects and sessions as in the browser, on every computer. Projects can also live in a folder on your computer. They appear in the same sidebar, and you can follow them and send prompts from any browser.

## Install and sign in

The Windows version is not published yet. On Linux, save the AppImage in a permanent location and make it executable.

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

If no release is published, `install` builds the app from source. **Check updates** in the app updates such a build too; see [Updates and recovery](#updates-and-recovery).

On the first start, enter your **lead server URL**: the address you open UCCH at in a browser, such as `https://ucch.example.com`. The app checks that a UCCH server answers there. Plain `http://` works only for a server on your own network. An app that was already signed in keeps its server and is not asked.

Then sign in to your UCCH account in the window, as you do in a browser. The sign-in page shows the lead server, with **Change**. The first account to sign in owns this computer in the app, and signing in links the computer to it. See **Settings → Account → Desktop apps** for linked devices, to rename a computer or sign it out. A computer signed out there is not linked again until you choose **Link this computer** in the tray menu.

- **Offline:** the app needs a connection to your server. Without one it says so, with **Try again** and **Change server**.
- **Change server:** choose **Change server…** in the tray menu, or on the page shown when the server cannot be reached. After you confirm, you are signed out and this computer is unlinked from the old server. File sync with it stops. Folders stay where they are.

To build the Linux app from source instead, run `bash scripts/desktop/build-linux.sh` in a checkout. On Arch Linux that build can [update itself](#updates-and-recovery). On other systems, pull and run the script again.

## Projects on this computer

Choose **New project**. In the app, the dialog starts with **Project location**. **Cloud** is selected. A browser does not show this choice.

Choose **This device** and the same dialog asks for:

- **Existing folder:** the folder is used as it is and stays where it is.
- **Git:** cloned into `~/UCCH` with this computer's own Git sign-in.
- **Empty:** a new folder in `~/UCCH`, with the name you type. The other two take the name of the folder or repository.

**Enable cloud file sync** is off. Your server then keeps only the project's entry and its chats. With it on, the server also keeps a copy of the files.

**Create project** opens a system dialog that asks what your cloud account may do in the folder: **Ask before risky commands**, **Full access** or **Cancel**. The permission lasts until you remove it, under **This device** or on the web.

**New session** works for these projects in the app, in a browser and on your phone. The project's folder decides where the session runs. The harness and model come from the sign-ins on that computer.

- Sessions work directly in the folder, so two of them can change the same file. Turn on **New branch for every session** in your preferences to give each its own branch and folder.
- The web shows the chat, files and changes. Files are read-only there. The terminal and the preview are not available for these sessions yet.
- The message box sends text. Pictures, files, plan mode and the other modes are not available for these sessions yet.
- If the computer is offline, your message waits and is sent when it is back. The app must be running there.
- Other members of the workspace can see the project and its chats. Only you can send prompts to your computer and read its files.

In the sidebar, a cloud or laptop icon says where each project and session runs. Beside it is that machine's name, as Admin → Servers has it. The dot in front is green while that machine is online and red while it is not.

The folder is **not** a sandbox: an agent's commands run as your user and can read your other files. The conversation, with any code in it, is kept on the lead server.

## This device

Choose **Settings → This device**, or **This device…** in the tray menu. Only the app shows this page. It holds what only this computer may decide. The app draws it itself, so the cloud page around it cannot change anything in it.

- **Only on this computer:** projects from before that are not in your account. Tick the ones to add. Their chats come along. The app offers this once after the update.
- **Projects on this computer:** every project with a folder here, and file sync.
- **Work from the cloud:** what sessions may do on this computer.
- **AI sign-ins:** Claude Code, Codex and Antigravity (`agy`, on the PATH before UCCH starts). Sessions on this computer use these, not the ones on the server. The built-in loop uses your cloud account's keys, so prompts and relevant context go through the cloud.
- **Connection:** checks the way to your server.

Stopping file sync leaves both copies in place. Your computer decides which folders sync: when the server names a folder this computer has not approved, the app asks you once and shows the path. Git's settings and hooks never come from the server.

## Send work to the cloud

In a session that runs on this computer, ask the agent to run something on a server: "run the tests on worker-1", or "on whichever server has room". The project must also exist in your cloud account, from the same Git repository. If none or more than one matches, the agent is told which there are.

- Your uncommitted changes go along. Files git ignores do not. Files that look like secrets and are not ignored are named first, and you decide.
- The work gets no more permission than the session that asked for it.
- You can close the laptop. The work goes on, and the session here continues with the result when the laptop is back.
- Changes come back as a branch. Nothing is merged by itself.

## Work from the cloud

A **cloud** project can also run a session on your computer. Open **New session** and choose the computer under **Where**, in the app, in the browser or on your phone. If the app on that computer is too old, the dialog says so. In the app on that computer it offers **Update UCCH**; elsewhere it says how to update it. **Connect this project** appears, in the app on that computer, when the project has no folder there. It asks for a clone of the same repository, or clones it into `~/UCCH`, and then for your permission.

Each project needs permission once, given on the computer in a system dialog. The web shows these permissions and can remove them, not add them. If a permission is set to ask each time, the computer asks **Run this on your computer?**. A request nobody answers ends after 10 minutes.

These sessions work in a separate copy of the project, unlike sessions of a project on this computer. **Finish and bring changes back** ends one and puts its changes on a branch. The copy is **not** a sandbox either.

The tray menu shows what runs for the cloud, with **Stop all**.

## Move older chats to the cloud

To go on with an older chat on the server instead of on this computer, open **This device**, open the project, then choose **Move to the cloud…** beside the chat. Import the project first if it has no cloud repository. Sessions do not move from the cloud to a computer: start one that runs on it instead.

The conversation, commits and uncommitted changes go along. The dialog names the files git ignores and copies only those you tick. It asks before it sends more than 500 MB, or files that look like secrets. Pictures in earlier messages stay behind. The agent's next turn starts from a summary of the conversation. Only the person who started a session can move it this way.

**Only one copy can be worked in.** While the move runs, a line under the chat says how far it is:

| You see | What it means |
| --- | --- |
| **Stop the move** | Nothing has switched. The session stays here. |
| **Continue here** | This copy is closed, but the other side has not been asked to take over. The chat stays on this computer, and you can move it again. |
| Neither | The other side may have taken over. UCCH asks until it answers. |
| **Make a copy here** | The other side does not answer, or knows nothing of the session any more. This starts a *new* chat on this computer from the copy here, which you can move again. The other one may still exist. |
| **Open there** | Done. This copy stays, read-only. Settle it when you no longer need it. |

A move to the cloud leaves your project folder as it is.

## Import a project to the cloud

This makes a separate cloud project from a folder. To keep working in the folder, add it to your account instead. Open **This device** and choose **Import to cloud** beside the project. Connect a Git account to your cloud account first, under **Settings → Git Provider**.

Choose the Git provider, owner and repository name, and a project name. A project key is optional. UCCH then:

1. Creates an empty repository. If the name is taken, nothing has changed yet: choose another name.
2. Starts Git in the folder if needed, and commits every file that `.gitignore` does not exclude. You see the list first, and files that look like secrets need your agreement.
3. Uploads the commits, branches and tags to the cloud, which pushes them without force. Branches of UCCH sessions (`ucch/…`) are not included.
4. Points the project's `origin` at the new repository. If there was another remote, you confirm replacing it first. The history is kept.
5. Clones the repository as a new cloud project.

Your project stays on this computer. The two share the repository but do not synchronise: push and pull to move work between them. If a step fails, choose **Try again** to go on from it. Closing UCCH during an import forgets its progress; delete the unfinished repository or choose another name.

Projects that use Git LFS or run in WSL cannot be imported yet. All earlier commits are uploaded, so check them for secrets.

## Updates and recovery

Choose **Check updates** in the account menu. If there is a newer version on GitHub, the app downloads it, installs it and restarts by itself. The menu and the account bar show its progress. While an agent, a clone or an import is at work on this computer, the update waits for it. Sessions in the cloud are not affected.

The projects, chats and settings you see come from your server. **Check updates** also loads the server's newest version of them. A change on GitHub reaches them when the server is deployed.

The app also checks every 15 minutes. What it finds by itself is installed in a quiet moment and never restarts the app; choose **Restart to update** when it appears, or quit UCCH later. **Check for updates** in the tray menu does the same as the button. If the new application fails its health check, the updater attempts to restore the previous version.

**A build from source, on Arch Linux:** **Check updates** installs the released version if there is one. Otherwise it downloads the newest code on `main`, builds it and restarts. The build takes minutes and runs in the background; you can keep working. It starts only when you choose it, never by itself. It does not touch your own checkout, so changes there that are not on `main` are not in the new version. If a build fails, the installed version stays, and `update.log` in the application data directory says why. A copy installed before this was added needs `bash scripts/arch.sh install` once more.

New versions are published for each push to main whose tests pass. See [release signing](nodes.md#personal-devices) for the key this needs.

If startup repeatedly fails, quit UCCH from the tray and preserve the entire application data directory before reinstalling. Keep the database and its backups together. Never send the keys directory or cached credentials in a support request.

If this computer does not connect, open **This device** and choose **Check connection**. It checks the server's name, certificate, answer, clock and live connection, then the version and the disk, and says what to do about the first problem. **Copy report** copies the result for whoever runs the server. It includes the server's address, and no project, file or folder.

For a lost computer, revoke its entry in **Desktop apps** and rotate any credentials accessible on that machine. A disconnected computer cannot receive a revocation until it reconnects.
