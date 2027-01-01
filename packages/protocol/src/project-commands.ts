import { z } from "zod";

import {
  PROJECT_COMMAND_DESCRIPTION_MAX,
  PROJECT_COMMAND_LABEL_MAX,
  PROJECT_COMMAND_MAX,
  PROJECT_CHECK_TIMEOUT_MAX_SECONDS,
  PROJECT_COMMANDS_MAX,
} from "./plain.js";

/**
 * A project's command buttons, kept in `.agent/commands.json`.
 *
 * The file is the source of truth: the app's header reads it, the Manage
 * dialog writes it, and an agent or a person may edit it by hand. A click
 * sends only the command's `id`; the server reads the command line from the
 * file itself, so a client never hands the terminal a string to run.
 */

export const ProjectCommandId = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "lowercase letters, digits, dashes and underscores");

/**
 * What a check looks at. `test-changed` runs only the tests a change reaches:
 * `{base}` in its command is the commit the change is compared with.
 */
export const ProjectCheckScope = z.enum(["typecheck", "lint", "test-changed"]);
export type ProjectCheckScope = z.infer<typeof ProjectCheckScope>;

export const ProjectCommand = z.object({
  id: ProjectCommandId,
  label: z.string().trim().min(1).max(PROJECT_COMMAND_LABEL_MAX),
  command: z.string().trim().min(1).max(PROJECT_COMMAND_MAX),
  description: z.string().trim().max(PROJECT_COMMAND_DESCRIPTION_MAX).optional(),
  icon: z.string().max(40).optional(),
  /** Relative to the project root; the root when absent. Never outside it. */
  cwd: z.string().trim().max(500).optional(),
  /** Run before an agent's turn may end. Marking any command replaces the stack's default checks. */
  check: z.boolean().optional(),
  scope: ProjectCheckScope.optional(),
  /** A check's time limit; `PROJECT_CHECK_TIMEOUT_SECONDS` when absent. */
  timeoutSeconds: z.number().int().min(1).max(PROJECT_CHECK_TIMEOUT_MAX_SECONDS).optional(),
  /**
   * The project's smoke test (plan15 L1): each run session runs it first,
   * and fixes it before anything else when it fails. The first one marked wins.
   */
  smoke: z.boolean().optional(),
});
export type ProjectCommand = z.infer<typeof ProjectCommand>;

export const ProjectCommandsFile = z
  .object({ commands: z.array(ProjectCommand).max(PROJECT_COMMANDS_MAX) })
  .refine((file) => new Set(file.commands.map((c) => c.id)).size === file.commands.length, {
    message: "command ids must be unique",
    path: ["commands"],
  });
export type ProjectCommandsFile = z.infer<typeof ProjectCommandsFile>;

/** What `GET /api/projects/:hash/commands` answers: the list, and why the file was not read when it was not. */
export interface ProjectCommandsResponse {
  commands: ProjectCommand[];
  error: string | null;
}
