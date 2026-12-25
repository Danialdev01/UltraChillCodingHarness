"use client";

import type { ReactNode, RefObject } from "react";
import type { OpenMark } from "@/components/composer/use-writing-assist";
import { COMPOSER_TEXT } from "@/components/composer/composer-shell";
import type { WritingMark } from "@/lib/writing-ranges";
import { cn } from "@/lib/utils";

/**
 * What the writing help draws around the composer's textarea: behind it, the
 * same text unseen, carrying the red underlines and the gray suggestion; in
 * front, the popover of the word pointed at.
 */
export function WritingLayer({
  layerRef,
  text,
  marks,
  word,
  prompt,
  open,
  onFix,
  onIgnore,
  onAccept,
  onStay,
  onLeave,
}: {
  layerRef: RefObject<HTMLDivElement | null>;
  text: string;
  marks: readonly WritingMark[];
  word: string;
  prompt: string;
  open: OpenMark | null;
  onFix: (mark: WritingMark, suggestion?: string) => void;
  onIgnore: (mark: WritingMark) => void;
  onAccept: () => void;
  onStay: () => void;
  onLeave: () => void;
}) {
  const pieces: ReactNode[] = [];
  let at = 0;
  marks.forEach((mark, i) => {
    pieces.push(
      text.slice(at, mark.from),
      <span
        key={`${mark.from}:${mark.wrong}`}
        data-mark={i}
        className="decoration-destructive underline decoration-wavy decoration-1 underline-offset-3 [text-decoration-skip-ink:none]"
      >
        {mark.wrong}
      </span>,
    );
    at = mark.to;
  });
  pieces.push(text.slice(at));

  return (
    <>
      <div
        ref={layerRef}
        aria-hidden
        data-testid="writing-layer"
        className={cn(COMPOSER_TEXT, "pointer-events-none absolute inset-0 overflow-hidden wrap-break-word whitespace-pre-wrap text-transparent select-none", prompt && "pr-12")}
      >
        {pieces}
        {(word || prompt) && (
          <span data-testid="writing-ghost" className="text-muted-foreground">
            {word || prompt}
          </span>
        )}
        {"\u200b"}
      </div>
      {prompt && (
        <>
          <span role="status" className="sr-only">
            Suggested prompt: {prompt}. Press Tab to use it.
          </span>
          <button
            type="button"
            tabIndex={-1}
            aria-label="Use the suggested prompt"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onAccept}
            className="border-border text-muted-foreground hover:text-foreground absolute top-1.5 right-0 z-10 rounded border px-1.5 text-xs leading-5"
          >
            Tab
          </button>
        </>
      )}
      {open && (
        <div
          role="group"
          aria-label={`Fix ${open.mark.wrong}`}
          data-testid="writing-fix"
          onMouseDown={(e) => e.preventDefault()}
          onPointerEnter={onStay}
          onPointerLeave={(e) => e.pointerType === "mouse" && onLeave()}
          style={{ left: open.left, bottom: open.bottom }}
          className="bg-popover text-popover-foreground border-border absolute z-50 flex w-60 max-w-full flex-col gap-1.5 rounded-lg border p-2 text-sm shadow-md"
        >
          <div className="flex flex-wrap gap-1">
            {open.mark.suggestions.map((suggestion, i) => (
              <button
                key={suggestion}
                type="button"
                tabIndex={-1}
                onClick={() => onFix(open.mark, suggestion)}
                className={cn("hover:bg-accent rounded-md px-2 py-1 text-left font-medium", i === 0 && "bg-muted")}
              >
                {suggestion || "Remove"}
              </button>
            ))}
          </div>
          {open.mark.reason && <p className="text-muted-foreground px-1 text-xs">{open.mark.reason}</p>}
          <button
            type="button"
            tabIndex={-1}
            onClick={() => onIgnore(open.mark)}
            className="text-muted-foreground hover:text-foreground hover:bg-accent rounded-md px-1 py-1 text-left text-xs"
          >
            Ignore word
          </button>
        </div>
      )}
    </>
  );
}
