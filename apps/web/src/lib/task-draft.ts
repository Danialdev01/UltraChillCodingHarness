/**
 * A planned task put into a chat's prompt box, rather than sent.
 *
 * Picking a task -- from `/list` in a chat, or "start a session" on the
 * Planned board -- writes its plan into the box and attaches its files, so
 * the person can edit the prompt, add more, or change their mind before
 * anything runs. The task is linked to the session (and goes In progress)
 * only when the message actually goes (`takePendingTasks`).
 */

import type { MessageImage } from "@ucch/protocol"

import { composeMessage, modelImages, type Attachment } from "./attachments";
import { taskPrompt, tasksPrompt, type Task } from "./tasks-api";
import type { StagedUpload } from "./uploads-api";

/**
 * The chip id of a file the task owns. Taking such a chip off the box must
 * leave the upload alone: the task still names it.
 */
const TASK_UPLOAD_PREFIX = "task-upload-";

export function isTaskUpload(attachment: Pick<Attachment, "id">): boolean {
  return attachment.id.startsWith(TASK_UPLOAD_PREFIX);
}

/** The project's staged files; the task's uploads are among them, kept while the task names them. */
async function stagedUploads(projectHash: string): Promise<StagedUpload[]> {
  const response = await fetch(`/api/projects/${projectHash}/uploads`, { credentials: "include" })
  if (!response.ok) throw new Error("Could not list the project's uploads.")
  return ((await response.json()) as { uploads: StagedUpload[] }).uploads
}

/**
 * The tasks' uploads as staged chips. One the store no longer has (expired,
 * or the task is in another project) is left out: the prompt still names it.
 */
export function taskAttachments(tasks: readonly Task[], staged: readonly StagedUpload[]): Attachment[] {
  const byId = new Map(staged.map((upload) => [upload.id, upload]))
  const seen = new Set<string>()
  const out: Attachment[] = []
  for (const task of tasks) {
    for (const ref of task.references) {
      if (ref.kind !== "upload" || seen.has(ref.uploadId)) continue
      const upload = byId.get(ref.uploadId)
      if (!upload) continue
      seen.add(ref.uploadId)
      out.push({
        id: `${TASK_UPLOAD_PREFIX}${upload.id}`,
        name: upload.name,
        size: upload.size,
        type: upload.contentType,
        text: null,
        uploadId: upload.id,
        status: "staged",
        ...(upload.extract ? { extract: upload.extract } : {}),
      })
    }
  }
  return out
}

/** What picking these tasks puts in the prompt box: their plan, and their files. */
export async function taskDraft(
  projectHash: string,
  tasks: readonly Task[],
): Promise<{ text: string; attachments: Attachment[] }> {
  const text = tasksPrompt(tasks)
  const hasUploads = tasks.some((task) => task.references.some((ref) => ref.kind === "upload"))
  // The files are a help, not the point: a failed listing still fills the box.
  const staged = hasUploads ? await stagedUploads(projectHash).catch(() => []) : []
  return { text, attachments: taskAttachments(tasks, staged) }
}

/**
 * The message one task is sent as when it runs without the prompt box
 * (`/queue`): its plan, then its files as the composer would attach them --
 * the manifest that has the server copy them into the workspace before the
 * turn, and its pictures for the model to look at.
 */
export function taskMessage(task: Task, staged: readonly StagedUpload[]): { text: string; images: MessageImage[] } {
  const attachments = taskAttachments([task], staged)
  return { text: composeMessage(taskPrompt(task), attachments), images: modelImages(attachments) }
}

/** `taskMessage` for each task, listing the project's uploads once. */
export async function taskMessages(
  projectHash: string,
  tasks: readonly Task[],
): Promise<{ text: string; images: MessageImage[] }[]> {
  const hasUploads = tasks.some((task) => task.references.some((ref) => ref.kind === "upload"))
  // As in `taskDraft`: a failed listing still sends the plans, which name the files.
  const staged = hasUploads ? await stagedUploads(projectHash).catch(() => []) : []
  return tasks.map((task) => taskMessage(task, staged))
}

/** `addition` after whatever is already typed, a blank line between. */
export function appendToDraft(current: string, addition: string): string {
  return current.trim() ? `${current.trimEnd()}\n\n${addition}` : addition
}

// -- Tasks waiting for the message that starts them --------------------------

const pendingKey = (threadId: string) => `ucch:pending-tasks:${threadId}`

interface PendingTask {
  id: string
  title: string
}

function readPending(threadId: string): PendingTask[] {
  try {
    const raw = sessionStorage.getItem(pendingKey(threadId))
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(parsed)
      ? parsed.filter((t): t is PendingTask => typeof t?.id === "string" && typeof t?.title === "string")
      : []
  } catch {
    return []
  }
}

/**
 * Remembers that these tasks were put in this session's prompt box. In
 * session storage, so the new-session dialog can hand them to the chat it
 * opens, and a reload before sending keeps them.
 */
export function addPendingTasks(threadId: string, tasks: readonly Task[]): void {
  const current = readPending(threadId)
  const next = [...current, ...tasks.filter((t) => !current.some((c) => c.id === t.id)).map((t) => ({ id: t.id, title: t.title }))]
  try {
    sessionStorage.setItem(pendingKey(threadId), JSON.stringify(next))
  } catch {
    // Storage refused: the task is simply not linked on send.
  }
}

/**
 * The pending tasks a sent message started: those whose title it still
 * carries. One deleted from the box before sending was not started, and
 * stays Planned. Every pending task is forgotten either way.
 */
export function takePendingTasks(threadId: string, sentText: string): string[] {
  const pending = readPending(threadId)
  if (pending.length === 0) return []
  try {
    sessionStorage.removeItem(pendingKey(threadId))
  } catch {
    // Nothing to forget, then.
  }
  return pending.filter((t) => t.title.trim() && sentText.includes(t.title.trim())).map((t) => t.id)
}
