# UCCH Native

Download UCCH from **/download** on your UCCH server. The desktop app runs a local copy of the workspace interface. Your computer must stay awake for work running on it.

## Install and sign in

On Windows, open the per-user installer. Check the publisher before you accept it. On Linux, save the AppImage in a permanent location and make it executable.

```sh
chmod +x UCCH-linux-x64.AppImage
./UCCH-linux-x64.AppImage
```

Choose **Sign in** in the tray menu. In your browser, check the account and device before you approve the connection. Only approve requests that you started. Check **Settings → Account → Desktop apps** to see linked devices, rename a computer or sign it out.

## Choose where to work

- **Cloud** keeps the working copy and runs on the server. Use it when you need a session to continue after you close your laptop.
- **Native** uses files on your computer. Make a backup or commit your existing work before giving an agent access. Treat agent commands as commands run by your own user.
- **Sync** is intended for work that can move between your computer and the server. Only enable it for files you can share with the workspace. Verify that changes arrived on the other machine before removing a local copy.

Desktop features depend on the installed build. See the [implementation checklist](plan/plan14.md#implementation-checklist) for features still in development. Keep an independent backup of local work. Signing out a device does not back up its files.

## Updates and recovery

Use **Check for updates** in the tray menu to request an immediate check. The app also checks every 15 minutes. Application updates wait for an idle period. A shell update can require a restart. If the new application fails its health check, the updater attempts to restore the previous version.

If startup repeatedly fails, quit UCCH from the tray and preserve the entire application data directory before reinstalling. Keep the database and its backups together. Never send the keys directory or cached credentials in a support request.

For a lost computer, revoke its entry in **Desktop apps** and rotate any credentials accessible on that machine. A disconnected computer cannot receive a revocation until it reconnects.
