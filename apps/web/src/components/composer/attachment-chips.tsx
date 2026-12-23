"use client";

import type { ReactNode } from "react";
import { AlertCircleIcon, CheckIcon, Loader2Icon, PencilIcon, XIcon } from "lucide-react";
import { AttachmentThumb, thumbKindOf } from "@/components/attachment-thumb";
import {
  describeAttachment,
  excludedReason,
  isPlaceable,
  previewKindOf,
  tokenLabel,
  type Attachment,
} from "@/lib/attachments";

/**
 * The files staged in a composer, above what is being typed: images, PDFs
 * and Word files as small previews (when `hash` says where to fetch them
 * from), every other file as a chip that says how far its upload has got.
 *
 * `leading` goes first in the chip row -- the session chat's code reference --
 * and keeps the row open on its own.
 */
export function AttachmentChips({
  files,
  hash,
  leading,
  onPreview,
  onEdit,
  onRemove,
}: {
  files: readonly Attachment[];
  /** The project the files are staged in, for the previews. Without it every file is a chip. */
  hash?: string;
  leading?: ReactNode;
  /** Opens a staged file. */
  onPreview: (file: Attachment) => void;
  /** Opens the image editor on a staged image. Without it there is no pencil. */
  onEdit?: (file: Attachment) => void;
  onRemove: (file: Attachment) => void;
}) {
  const thumbed = (file: Attachment) => hash !== undefined && Boolean(thumbKindOf(file.name));
  const editable = (file: Attachment) => onEdit !== undefined && isPlaceable(file) && previewKindOf(file) === "image";
  return (
    <>
      {files.some(thumbed) && (
        // Images, PDFs and Word files as small previews, above the
        // chips: what you attached is shown, not just named.
        <div className="flex flex-wrap gap-2 px-3 pt-3" aria-label="Attached files">
          {files.filter(thumbed).map((file) => (
            <AttachmentThumb
              key={file.id}
              hash={hash!}
              name={file.name}
              uploadId={file.uploadId}
              status={file.status === "failed" ? "failed" : isPlaceable(file) ? "ready" : "uploading"}
              error={file.error}
              onOpen={isPlaceable(file) ? () => onPreview(file) : undefined}
              onEdit={editable(file) ? () => onEdit!(file) : undefined}
              onRemove={() => onRemove(file)}
            />
          ))}
        </div>
      )}
      {(files.some((file) => !thumbed(file)) || leading) && (
        // Inside the box and above the text: what you attached is part
        // of the message you are writing, not a separate tray.
        <div className="flex flex-wrap gap-1.5 px-3 pt-3">
          {leading}
          {files.filter((file) => !thumbed(file)).map((file) => (
            <span
              key={file.id}
              title={
                file.status === "failed"
                  ? `Upload failed: ${file.error ?? "unknown error"}`
                  : file.status === "uploading"
                    ? "Uploading…"
                    : // What the model will be told about this file: its
                      // text inline up to the model's budget, and the
                      // whole file copied into .attachments/ to read.
                      [
                        file.url ? `Fetched from ${file.url}` : null,
                        file.text !== null
                          ? `The agent reads its text${tokenLabel(file) ? ` (${tokenLabel(file)})` : ""}; long files are excerpted and read in full from the workspace copy`
                          : `The agent reads it from the workspace copy (${excludedReason(file)})`,
                        file.extract?.warning ?? null,
                        "It can also add the file to the project on request",
                      ]
                        .filter(Boolean)
                        .join(". ")
              }
              className={`flex max-w-40 items-center gap-1.5 rounded-md py-1 pr-1 pl-2 text-xs @md:max-w-64 ${
                file.status === "failed"
                  ? "border-destructive/40 text-destructive border"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              {file.status === "uploading" ? (
                <Loader2Icon className="size-3 shrink-0 animate-spin" />
              ) : file.status === "failed" ? (
                <AlertCircleIcon className="size-3 shrink-0" />
              ) : (
                <CheckIcon className="text-ucch-active size-3 shrink-0" />
              )}
              {/* Staged files are worth a second look before sending --
                  a screenshot pasted from the clipboard is the case that
                  needs it, since nothing has shown it yet. One still
                  uploading has nothing on the server to show. */}
              {isPlaceable(file) ? (
                <button
                  type="button"
                  onClick={() => onPreview(file)}
                  title={`Open ${file.name}`}
                  className="hover:text-foreground min-w-0 truncate text-left"
                >
                  {describeAttachment(file)}
                </button>
              ) : (
                <span className="truncate">{describeAttachment(file)}</span>
              )}
              {editable(file) && (
                <button
                  type="button"
                  onClick={() => onEdit!(file)}
                  title={`Draw on or crop ${file.name}`}
                  className="hover:text-foreground shrink-0 rounded-sm p-0.5"
                >
                  <PencilIcon className="size-3" />
                  <span className="sr-only">Edit {file.name}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onRemove(file)}
                className="hover:text-foreground shrink-0 rounded-sm p-0.5"
              >
                <XIcon className="size-3" />
                <span className="sr-only">Remove {file.name}</span>
              </button>
            </span>
          ))}
        </div>
      )}
    </>
  );
}
