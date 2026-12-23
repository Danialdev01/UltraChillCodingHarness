"use client";

import { useCallback, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type RefObject } from "react";
import { clipboardFiles, pasteCarriesText, readAttachment, type Attachment } from "@/lib/attachments";
import { UploadTracker } from "@/lib/upload-tracker";

/** What the injected `upload` hands back once the server has a file. */
export interface ComposerUpload {
  uploadId: string;
  name: string;
  mediaType: string;
  size: number;
}

/** Where a staged file has got to. `done` is an `Attachment`'s `staged`. */
export type ComposerAttachmentStatus = "uploading" | "done" | "failed";

/** The status in the words this hook's callers use. */
export function attachmentStatus(file: Attachment): ComposerAttachmentStatus {
  return file.status === "staged" ? "done" : file.status;
}

/**
 * Files staged in a composer: picked, pasted or dropped, each uploaded at
 * once through `upload`, and tracked so a send can wait for them.
 *
 * Modelled on the session chat's own staging (which also reads links, task
 * files and Resources rows, and stays in `project-chat.tsx`). The files are
 * `Attachment`s, so `AttachmentChips` draws them as they are.
 */
export function useComposerAttachments({
  upload,
  discard,
}: {
  upload: (file: File) => Promise<ComposerUpload>;
  /** Drops a staged file the person removed. Best-effort: staging expires on its own. */
  discard?: (uploadId: string) => void | Promise<void>;
}): {
  files: Attachment[];
  /** Files that reached the server, in order. */
  staged: Attachment[];
  /** How many uploads are still running. */
  uploading: number;
  addFiles: (list: ArrayLike<File> | null) => Promise<void>;
  remove: (file: Attachment) => void;
  /** Forgets every file without discarding it: for after a send that carried them. */
  clear: () => void;
  /** Resolves once nothing is in flight, including uploads started meanwhile. */
  settled: () => Promise<void>;
  /** For the textarea: a pasted screenshot is staged like a picked file. */
  onPaste: (e: ClipboardEvent<HTMLElement>) => void;
  /** For the drop area; `dragging` is true while files are over it. */
  dropProps: {
    onDragEnter: (e: DragEvent<HTMLElement>) => void;
    onDragOver: (e: DragEvent<HTMLElement>) => void;
    onDragLeave: (e: DragEvent<HTMLElement>) => void;
    onDrop: (e: DragEvent<HTMLElement>) => void;
  };
  dragging: boolean;
  /** Spread on a hidden `<input>`; `openPicker` clicks it. */
  fileInputProps: {
    ref: RefObject<HTMLInputElement | null>;
    type: "file";
    multiple: true;
    className: string;
    onChange: (e: ChangeEvent<HTMLInputElement>) => void;
  };
  openPicker: () => void;
} {
  const [files, setFiles] = useState<Attachment[]>([]);
  const [, setTick] = useState(0);
  const tracker = useRef<UploadTracker | null>(null);
  tracker.current ??= new UploadTracker(() => setTick((t) => t + 1));
  const inputRef = useRef<HTMLInputElement | null>(null);

  const stageOne = useCallback(
    async (attachment: Attachment, file: File) => {
      try {
        const done = await upload(file);
        setFiles((current) =>
          current.map((a) =>
            a.id === attachment.id
              ? { ...a, uploadId: done.uploadId, name: done.name, type: done.mediaType, size: done.size, status: "staged" as const }
              : a,
          ),
        );
      } catch (e) {
        setFiles((current) =>
          current.map((a) =>
            a.id === attachment.id
              ? { ...a, status: "failed" as const, error: e instanceof Error ? e.message : String(e) }
              : a,
          ),
        );
      }
    },
    [upload],
  );

  const addFiles = useCallback(
    async (list: ArrayLike<File> | null) => {
      if (!list?.length) return;
      const picked = Array.from(list);
      // Tracked from the first read, so a send pressed before the chips even
      // appear still waits for these files.
      await tracker.current!.track(
        (async () => {
          const read = await Promise.all(
            picked.map((file, i) => readAttachment(file, `${Date.now()}-${i}-${file.name}`)),
          );
          setFiles((current) => [...current, ...read]);
          await Promise.all(read.map((attachment, i) => stageOne(attachment, picked[i]!)));
        })(),
      );
    },
    [stageOne],
  );

  const remove = useCallback(
    (file: Attachment) => {
      if (file.uploadId && discard) void Promise.resolve(discard(file.uploadId)).catch(() => {});
      setFiles((current) => current.filter((a) => a.id !== file.id));
    },
    [discard],
  );

  const clear = useCallback(() => setFiles([]), []);
  const settled = useCallback(() => tracker.current!.settled(), []);

  const onPaste = useCallback(
    (e: ClipboardEvent<HTMLElement>) => {
      const pasted = clipboardFiles(e.clipboardData);
      if (pasted.length === 0) return;
      // Only a paste with nothing to type is swallowed, so pasting a table
      // that travels with an image of itself still types.
      if (!pasteCarriesText(e.clipboardData)) e.preventDefault();
      void addFiles(pasted);
    },
    [addFiles],
  );

  // A depth count rather than a flag: dragenter and dragleave fire for every
  // child the pointer crosses.
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const carriesFiles = (e: DragEvent<HTMLElement>) => e.dataTransfer.types.includes("Files");
  const dropProps = {
    onDragEnter: (e: DragEvent<HTMLElement>) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (carriesFiles(e)) e.preventDefault();
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (!carriesFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setDragging(false);
      void addFiles(e.dataTransfer.files);
    },
  };

  return {
    files,
    staged: files.filter((a) => a.status === "staged" && a.uploadId !== null),
    uploading: tracker.current.size,
    addFiles,
    remove,
    clear,
    settled,
    onPaste,
    dropProps,
    dragging,
    fileInputProps: {
      ref: inputRef,
      type: "file",
      multiple: true,
      className: "hidden",
      onChange: (e: ChangeEvent<HTMLInputElement>) => {
        void addFiles(e.target.files);
        e.target.value = "";
      },
    },
    openPicker: () => inputRef.current?.click(),
  };
}
