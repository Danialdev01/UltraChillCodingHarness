/**
 * Webhooks (Settings -> API access): addresses of another app that UCCH tells
 * when something happens in the person's sessions. The signing secret is
 * returned once, when a webhook is made or its secret replaced.
 */

export const WEBHOOK_EVENTS = [
  { id: "session.created", label: "Session created" },
  { id: "turn.started", label: "Turn started" },
  { id: "turn.completed", label: "Turn completed" },
  { id: "turn.failed", label: "Turn failed" },
  { id: "permission.requested", label: "Permission requested" },
  { id: "choice.requested", label: "Choice requested" },
  { id: "run.waiting", label: "Run waiting" },
  { id: "run.finished", label: "Run finished" },
  { id: "review.completed", label: "Review completed" },
  { id: "review.failed", label: "Review failed" },
] as const

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]["id"]

export interface Webhook {
  id: string
  name: string
  url: string
  events: WebhookEvent[]
  /** Null: every workspace. */
  workspaceId: string | null
  enabled: boolean
  pausedReason: string | null
  createdAt: string
}

export interface WebhookDelivery {
  id: string
  event: string
  status: "pending" | "delivered" | "failed"
  attempts: number
  responseStatus: number | null
  error: string | null
  createdAt: string
  nextAttemptAt: string | null
}

export type WebhookInput = Pick<Webhook, "name" | "url" | "events" | "workspaceId">

async function call<T>(method: string, path: string, fallback: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/webhooks${path}`, {
    method,
    credentials: "include",
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  const answer = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(answer.error ?? fallback)
  return answer
}

const at = (id: string) => `/${encodeURIComponent(id)}`

export const fetchWebhooks = () =>
  call<{ webhooks: Webhook[]; available: boolean }>("GET", "", "Could not load your webhooks.")

export const createWebhook = (input: WebhookInput) =>
  call<{ webhook: Webhook; secret: string }>("POST", "", "Could not add the webhook.", input)

export const updateWebhook = (id: string, change: Partial<WebhookInput> & { enabled?: boolean }) =>
  call<{ webhook: Webhook }>("PATCH", at(id), "Could not change the webhook.", change)

export const deleteWebhook = (id: string) => call<{ ok: true }>("DELETE", at(id), "Could not delete the webhook.")

export const rotateWebhookSecret = (id: string) =>
  call<{ secret: string }>("POST", `${at(id)}/secret`, "Could not replace the secret.")

export const testWebhook = (id: string) =>
  call<{ delivery: WebhookDelivery }>("POST", `${at(id)}/test`, "Could not send the test.")

export const fetchWebhookDeliveries = (id: string) =>
  call<{ deliveries: WebhookDelivery[] }>("GET", `${at(id)}/deliveries`, "Could not load the deliveries.")

export const resendWebhookDelivery = (id: string, deliveryId: string) =>
  call<{ delivery: WebhookDelivery }>("POST", `${at(id)}/deliveries${at(deliveryId)}/resend`, "Could not send it again.")
