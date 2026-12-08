/**
 * How long a settled session stays in a project workspace's Settled list
 * before the server deletes it -- conversation, screenshots and attachments
 * (`.agent/session/`). Its work is already on the base branch. A pinned one
 * is kept. Delete it sooner from its menu.
 */
export const SETTLED_SESSION_RETENTION_DAYS = 14;
