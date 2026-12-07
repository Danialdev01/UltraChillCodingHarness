# Spec

Task (Tasks board 3f6e235b): "Add function to share member files only. the view is like a gdrive but with
website and output preview." User did not answer clarifying questions; defaults chosen:

- New share audience `members`: only signed-in members of the project's workspace can open the link
  (no email list). Access level = `publicAccess` field (view/edit).
- Drive-like view (folder grid/breadcrumbs, file cards with thumbnails, preview pane) used on `/s/{token}`
  and on a new in-app "Shared" page listing shares a member can open (members-audience shares in the
  workspace, users-audience shares naming my email, and my own shares).
- Website preview: shared .html renders in a sandboxed iframe (allow-scripts, no same-origin) served from
  `/api/shares/:token/site/:grant/<path>`; grant = HMAC(shareId, expiry) issued to authorised viewers so the
  sandboxed (opaque-origin, cookieless) page can load its relative CSS/JS/images.
- Output preview: images, PDF, video, audio, markdown, CSV/text via existing previewKindFor.

Files: apps/server/src/file-shares.ts, file-shares-routes.ts (+test), index.ts wiring;
apps/web/src/lib/shares-api.ts, components/share-files-dialog.tsx, shared-files-page.tsx,
workspace-sharing-settings.tsx, new drive view component + in-app Shared page route.

# Todo
- [x] server: members audience (service + routes visit/identify) 
- [x] server: site grant + /site route for HTML preview
- [x] server: "shared with me" list endpoint
- [x] server tests
- [x] web: api types + dialog audience option + settings label
- [x] web: drive view component (grid, breadcrumbs, thumbnails, preview pane incl. website)
- [x] web: /s/{token} uses drive view; in-app Shared page + nav entry
- [x] typecheck + tests
