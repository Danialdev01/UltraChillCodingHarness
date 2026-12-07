/**
 * Every file upload in flight, with how far each has got, for the small
 * progress card at the bottom right (`UploadProgress`).
 *
 * `fetch` cannot report how much of a request body has been sent, so an
 * upload goes through `XMLHttpRequest` here and is handed back as an
 * ordinary `Response`: the callers keep their `response.ok` / `.json()`
 * handling and only swap `fetch` for `uploadWithProgress`.
 */

export interface UploadEntry {
  id: number
  name: string
  loaded: number
  total: number
  status: "uploading" | "done" | "failed"
}

let nextId = 1
let entries: readonly UploadEntry[] = []
const listeners = new Set<() => void>()
/** How long a finished batch stays on screen before the card goes. */
const LINGER_MS = 2500
let clearTimer: ReturnType<typeof setTimeout> | null = null

function emit() {
  for (const listener of listeners) listener()
}

function update(id: number, patch: Partial<UploadEntry>) {
  entries = entries.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry))
  // Once nothing is uploading, the whole batch clears together after a moment.
  if (clearTimer) clearTimeout(clearTimer)
  clearTimer = null
  if (entries.every((entry) => entry.status !== "uploading")) {
    clearTimer = setTimeout(() => {
      entries = entries.filter((entry) => entry.status === "uploading")
      emit()
    }, LINGER_MS)
  }
  emit()
}

export function subscribeUploads(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function uploadsSnapshot(): readonly UploadEntry[] {
  return entries
}

const EMPTY: readonly UploadEntry[] = []
export function uploadsServerSnapshot(): readonly UploadEntry[] {
  return EMPTY
}

/**
 * POSTs `body` to `url` like `fetch` would (cookies included), reporting its
 * progress to the upload card under `name`.
 */
export function uploadWithProgress(
  url: string,
  body: Blob,
  { name, headers = {}, method = "POST" }: { name: string; headers?: Record<string, string>; method?: string },
): Promise<Response> {
  const id = nextId++
  if (clearTimer) clearTimeout(clearTimer)
  clearTimer = null
  entries = [...entries, { id, name, loaded: 0, total: body.size, status: "uploading" }]
  emit()

  return new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(method, url)
    xhr.withCredentials = true
    xhr.responseType = "blob"
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value)
    xhr.upload.onprogress = (event) => {
      update(id, { loaded: event.loaded, total: event.lengthComputable ? event.total : body.size })
    }
    xhr.onload = () => {
      update(id, { loaded: body.size, status: xhr.status >= 200 && xhr.status < 300 ? "done" : "failed" })
      // A null-body status cannot be given a body, even an empty one.
      const empty = [101, 204, 205, 304].includes(xhr.status)
      resolve(
        new Response(empty ? null : (xhr.response as Blob), {
          status: xhr.status,
          statusText: xhr.statusText,
          headers: parseHeaders(xhr.getAllResponseHeaders()),
        }),
      )
    }
    xhr.onerror = () => {
      update(id, { status: "failed" })
      reject(new TypeError(`Could not upload ${name}: the connection failed.`))
    }
    xhr.onabort = () => {
      update(id, { status: "failed" })
      reject(new DOMException("The upload was cancelled.", "AbortError"))
    }
    xhr.send(body)
  })
}

function parseHeaders(raw: string): Headers {
  const headers = new Headers()
  for (const line of raw.trim().split(/[\r\n]+/)) {
    const at = line.indexOf(":")
    if (at > 0) {
      try {
        headers.append(line.slice(0, at).trim(), line.slice(at + 1).trim())
      } catch {
        // A header the Headers class refuses to hold is not one the callers read.
      }
    }
  }
  return headers
}
