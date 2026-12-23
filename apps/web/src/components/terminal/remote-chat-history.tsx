"use client"

import * as React from "react"
import { HistoryIcon, Loader2Icon, Trash2Icon } from "lucide-react"
import type { RemoteChatSummary } from "@ucch/protocol"

import { ConfirmDialog } from "@/components/confirm-dialog"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { deleteRemoteChat, listRemoteChats } from "@/lib/ssh-api"
import { relativeTime } from "@/lib/stats-format"
import { cn } from "@/lib/utils"

/**
 * The person's conversations with the agent on one server, newest first:
 * click one to open it, or delete it from its row. Read when the list is
 * opened, and again whenever `refreshKey` changes (after a send).
 */
export function RemoteChatHistory({
  hostId,
  currentChatId,
  refreshKey,
  onOpen,
  onDeleted,
}: {
  hostId: string | null
  currentChatId: string | null
  refreshKey: number
  onOpen: (chat: RemoteChatSummary) => void
  /** After the server has forgotten it; the panel starts afresh if it was the open one. */
  onDeleted: (chatId: string) => void
}) {
  const [open, setOpen] = React.useState(false)
  const [chats, setChats] = React.useState<RemoteChatSummary[] | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [deleting, setDeleting] = React.useState<RemoteChatSummary | null>(null)
  const [now, setNow] = React.useState(() => Date.now())

  // Another server's list is not this one's.
  React.useEffect(() => setChats(null), [hostId])

  React.useEffect(() => {
    if (!hostId || (!open && refreshKey === 0)) return
    let live = true
    listRemoteChats(hostId).then(
      (list) => {
        if (!live) return
        setChats(list)
        setError(null)
        setNow(Date.now())
      },
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    )
    return () => {
      live = false
    }
  }, [hostId, open, refreshKey])

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              title="Conversations"
              disabled={!hostId}
              className="text-muted-foreground hover:bg-muted hover:text-foreground flex size-6 items-center justify-center rounded-md disabled:opacity-50 [&_svg]:size-3.5"
            />
          }
        >
          <HistoryIcon />
          <span className="sr-only">Conversations</span>
        </PopoverTrigger>
        <PopoverContent align="end" className="flex w-72 flex-col p-1">
          <p className="text-muted-foreground px-2 py-1.5 text-xs font-medium">Conversations on this server</p>
          {error && chats === null ? (
            <p role="alert" className="text-destructive px-2 py-1.5 text-xs">
              {error}
            </p>
          ) : chats === null ? (
            <ListRowsSkeleton rows={3} className="flex flex-col gap-2 px-2 py-1.5" />
          ) : chats.length === 0 ? (
            <p className="text-muted-foreground px-2 py-1.5 text-xs">No conversations yet.</p>
          ) : (
            <ul className="max-h-80 overflow-y-auto" aria-label="Conversations">
              {chats.map((chat) => (
                <li key={chat.id} className="group/row relative">
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false)
                      onOpen(chat)
                    }}
                    aria-current={chat.id === currentChatId ? "true" : undefined}
                    className={cn(
                      "hover:bg-muted flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pr-8 pl-2 text-left text-xs",
                      chat.id === currentChatId && "bg-muted/60",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{chat.title || "Untitled"}</span>
                    {chat.running ? (
                      <Loader2Icon className="text-muted-foreground size-3 shrink-0 animate-spin" aria-label="Working" />
                    ) : (
                      <span className="text-muted-foreground shrink-0 tabular-nums">{relativeTime(chat.updatedAt, now)}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    title="Delete conversation"
                    onClick={() => setDeleting(chat)}
                    className="text-muted-foreground hover:text-destructive hover:bg-muted absolute top-1/2 right-1 flex size-6 -translate-y-1/2 items-center justify-center rounded-md opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
                  >
                    <Trash2Icon className="size-3" />
                    <span className="sr-only">Delete {chat.title || "conversation"}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </PopoverContent>
      </Popover>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => !next && setDeleting(null)}
        title="Delete this conversation?"
        description={
          deleting ? `"${deleting.title || "Untitled"}" and its history are removed from the server.` : undefined
        }
        onConfirm={async () => {
          if (!deleting) return
          await deleteRemoteChat(deleting.id)
          setChats((current) => current?.filter((c) => c.id !== deleting.id) ?? null)
          onDeleted(deleting.id)
        }}
      />
    </>
  )
}
