"use client";

import * as React from "react";
import { AlertCircleIcon, DownloadIcon, FileIcon } from "lucide-react";

import { ImageEditor, type EditorState } from "@/components/image-editor";
import { PdfViewer } from "@/components/pdf-viewer";
import { CodeLinesSkeleton } from "@/components/page-skeletons";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatBytes, previewKindOf } from "@/lib/attachments";
import { fetchUploadText, uploadContentUrl, type UploadText } from "@/lib/uploads-api";

/**
 * What the dialog needs to know about the thing it is showing.
 *
 * Satisfied by both shapes a chat carries: the composer's `Attachment`, which
 * has an upload id once it has been staged, and the `MessageAttachment` the
 * log records. Neither is named here, so this does not depend on which side of
 * the send it is being opened from.
 */
export interface PreviewableAttachment {
  name: string;
  size: number;
  type: string;
  /** Null when the upload never landed, and then there is nothing to show. */
  uploadId: string | null;
}

/**
 * An attachment, looked at.
 *
 * The preview is picked from the extension rather than from the type the
 * uploader claimed, because that is what the server will serve the bytes under
 * -- offering a preview the bytes would be refused for is worse than offering
 * none. Three mechanisms, each the safe one for its kind:
 *
 * An image goes in an `<img>`, which never runs script, so an SVG is a picture
 * and nothing else, with the tools to zoom, draw on and crop it around it. A PDF goes to `PdfViewer`, the browser's own viewer on a
 * `blob:` typed as a PDF, so the bytes cannot be read as anything else. Text
 * is fetched as a string and put in a `<pre>` -- never served as a document, which is why a
 * `.html` attachment is as safe to read as a `.txt`.
 *
 * Everything else has no preview, and says so next to the download, which is
 * always offered: that is the one thing that works for every attachment.
 */
export function AttachmentPreviewDialog({
  hash,
  attachment,
  onClose,
  onSaveImage,
}: {
  hash: string;
  /** The attachment to show, or null when the dialog is closed. */
  attachment: PreviewableAttachment | null;
  onClose: () => void;
  /** Takes the edited copy of an image that was drawn on or cropped. */
  onSaveImage: (source: PreviewableAttachment, file: File) => void;
}) {
  const open = attachment !== null && attachment.uploadId !== null;
  const image = attachment !== null && previewKindOf(attachment) === "image";
  const editor = React.useRef<EditorState>("clean");
  /** Closing was asked for with edits nowhere else: say so before dropping them. */
  const [asking, setAsking] = React.useState(false);

  function close() {
    editor.current = "clean";
    setAsking(false);
    onClose();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        // Escape in a label drops the label, not the picture.
        if (image && editor.current === "typing") return;
        if (image && editor.current === "edited") setAsking(true);
        else close();
      }}
    >
      <DialogContent className={image ? "@container flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-5xl" : "sm:max-w-3xl"}>
        <DialogHeader>
          <DialogTitle className="truncate pr-6 leading-snug">{attachment?.name ?? "Attachment"}</DialogTitle>
          <DialogDescription>
            {attachment ? `${attachment.type || "file"} · ${formatBytes(attachment.size)}` : ""}
          </DialogDescription>
        </DialogHeader>

        {asking && (
          <div role="alert" className="bg-muted flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2">
            <p className="min-w-0 flex-1">Close without saving your edits?</p>
            <Button variant="outline" size="sm" autoFocus onClick={() => setAsking(false)}>
              Keep editing
            </Button>
            <Button variant="destructive" size="sm" onClick={close}>
              Discard edits
            </Button>
          </div>
        )}

        {/* Keyed on the upload, so opening a second attachment starts its
            preview from scratch rather than showing the last one's state. */}
        {attachment?.uploadId &&
          (image ? (
            <ImageEditor
              key={attachment.uploadId}
              hash={hash}
              source={attachment}
              state={editor}
              onSave={(file) => {
                onSaveImage(attachment, file);
                close();
              }}
            />
          ) : (
            <>
              <PreviewBody key={attachment.uploadId} hash={hash} attachment={attachment} />
              <div className="flex justify-end">
                <DownloadButton hash={hash} uploadId={attachment.uploadId} name={attachment.name} />
              </div>
            </>
          ))}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The download, as a link rather than a fetch.
 *
 * An `<a download>` hands the save to the browser, which is what makes the
 * file land in the downloads folder with a progress indicator instead of
 * being buffered into memory by this page first. `download` carries the name
 * for a same-origin response; the server sends it in `Content-Disposition`
 * too, so the saved file is named correctly either way.
 */
export function DownloadButton({
  hash,
  uploadId,
  name,
  variant = "outline",
}: {
  hash: string;
  uploadId: string;
  name: string;
  variant?: "outline" | "ghost";
}) {
  return (
    <Button
      variant={variant}
      size="sm"
      nativeButton={false}
      render={
        <a href={uploadContentUrl(hash, uploadId, { download: true })} download={name} />
      }
    >
      <DownloadIcon />
      Download
    </Button>
  );
}

function PreviewBody({
  hash,
  attachment,
}: {
  hash: string;
  attachment: PreviewableAttachment;
}) {
  const kind = previewKindOf(attachment);
  const source = uploadContentUrl(hash, attachment.uploadId!);
  const [state, setState] = React.useState<"loading" | "ready" | "failed">("loading");

  if (!kind) {
    return (
      <Frame>
        <div className="text-muted-foreground flex flex-col items-center gap-2 p-8 text-center text-sm">
          <FileIcon className="size-5" />
          <p>There is no preview for this kind of file.</p>
          <p className="text-xs">Download it to open it in something that can.</p>
        </div>
      </Frame>
    );
  }

  if (kind === "text") return <TextPreview hash={hash} uploadId={attachment.uploadId!} />;

  return (
    <Frame>
      {state === "loading" && <Skeleton className="absolute inset-0 rounded-none" />}

      {state === "failed" ? (
        <Gone kind={kind} />
      ) : kind === "video" ? (
        <video
          src={source}
          controls
          playsInline
          preload="metadata"
          onLoadedMetadata={() => setState("ready")}
          onError={() => setState("failed")}
          className="h-full w-full object-contain"
        />
      ) : (
        <PdfViewer
          src={source}
          title={attachment.name}
          onLoad={() => setState("ready")}
          onError={() => setState("failed")}
          className="h-full w-full border-0 bg-white"
        />
      )}
    </Frame>
  );
}

/** A text attachment, as a string in an element rather than as a document. */
function TextPreview({ hash, uploadId }: { hash: string; uploadId: string }) {
  const [content, setContent] = React.useState<UploadText | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    void fetchUploadText(hash, uploadId)
      .then((read) => !cancelled && setContent(read))
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [hash, uploadId]);

  if (error) {
    return (
      <Frame>
        <div className="text-muted-foreground flex flex-col items-center gap-2 p-8 text-center text-sm">
          <AlertCircleIcon className="text-destructive size-5" />
          <p>{error}</p>
        </div>
      </Frame>
    );
  }

  if (!content) {
    return (
      <Frame>
        <CodeLinesSkeleton rows={6} />
      </Frame>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <Frame>
        {/* `overflow-auto` on the frame and no wrapping inside it: code is
            read in the lines it was written in, and a soft-wrapped diff or
            log is harder to read than a scrolled one. */}
        <pre className="h-full overflow-auto p-3 font-mono text-xs leading-relaxed">
          {content.text}
        </pre>
      </Frame>
      {content.truncated && (
        <p className="text-muted-foreground text-xs">
          Showing the first part of this file. Download it to read the rest.
        </p>
      )}
    </div>
  );
}

/**
 * An attachment whose bytes are no longer there.
 *
 * Staging expires, and placing a file into the project consumes its staged
 * copy -- so an attachment from an old conversation having gone is ordinary,
 * and worth saying plainly rather than leaving as a broken image.
 */
export function Gone({ kind }: { kind: "image" | "pdf" | "video" }) {
  return (
    <div className="text-muted-foreground flex flex-col items-center gap-2 p-8 text-center text-sm">
      <AlertCircleIcon className="text-destructive size-5" />
      <p>This attachment could not be shown.</p>
      <p className="text-xs">
        It may no longer be staged — attachments expire, and placing one in the project moves it —
        or it may not be a valid {kind === "pdf" ? "PDF" : kind === "video" ? "video" : "image"}.
      </p>
    </div>
  );
}

/** The fixed-height box every preview is drawn in, so the dialog never jumps. */
function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-muted/30 relative flex h-[min(60vh,32rem)] items-center justify-center overflow-hidden rounded-lg border">
      {children}
    </div>
  );
}
