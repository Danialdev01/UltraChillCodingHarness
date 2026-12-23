import { z } from "zod";
import { WORKSPACE_PERMISSIONS, WORKSPACE_ROLES } from "./plain.js";

/**
 * Who a person is in a workspace.
 *
 *   owner   created it; everything, and cannot be removed or demoted.
 *   admin   everything except deleting the workspace or touching the owner.
 *   member  works in it: creates projects and sessions, talks to agents.
 *   viewer  reads only.
 *
 * Shared between server and web so the UI hides exactly what the server
 * would refuse.
 */
export const WorkspaceRole = z.enum(WORKSPACE_ROLES);
export type WorkspaceRole = z.infer<typeof WorkspaceRole>;

/** The roles a person can be given -- `owner` is only ever the creator. */
export const AssignableRole = z.enum(["admin", "member", "viewer"]);
export type AssignableRole = z.infer<typeof AssignableRole>;

export const WorkspacePermission = z.enum(WORKSPACE_PERMISSIONS);
export type WorkspacePermission = z.infer<typeof WorkspacePermission>;

/**
 * Whose harness subscription a workspace's turns ran on. Every turn now bills
 * its sender's own login (`member`); the other values are kept so stored
 * workspaces, threads and backups from before still read.
 */
export const CredentialPolicy = z.enum(["member", "workspace", "either"]);
export type CredentialPolicy = z.infer<typeof CredentialPolicy>;

export const CredentialSource = z.enum(["member", "workspace"]);
export type CredentialSource = z.infer<typeof CredentialSource>;

export interface Membership {
  role: WorkspaceRole;
  /** Null follows the role's default. */
  canCreateProject: boolean | null;
  canCreateSession: boolean | null;
}

// What each role may do, and who may manage whom: `plain.ts`, for the browser.
