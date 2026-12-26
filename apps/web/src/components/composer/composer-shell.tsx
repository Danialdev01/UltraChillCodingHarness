"use client";

import { useCallback, useEffect, useRef, type ComponentProps, type ReactNode, type RefObject } from "react";
import { composerMaxLines, MIN_COMPOSER_LINES } from "@/lib/composer-size";
import { cn } from "@/lib/utils";

/**
 * The rounded card a chat is written in: what floats over it (a menu), the
 * staged files, the line being typed with whatever sits at its end, and a
 * row of pickers under it -- all inside one box that rings when focused.
 *
 * Only the box. What goes in each slot, and what Enter does, belongs to the
 * chat using it.
 */
export function ComposerShell({
  onSubmit,
  raised = false,
  overlay,
  attachments,
  textarea,
  trailing,
  footer,
  className,
}: {
  /** The form's submit, default already prevented. */
  onSubmit: () => void;
  /** A larger shadow at `@2xl`, for an opening screen where the box stands alone. */
  raised?: boolean;
  /** Drawn first, inside the box: a popup menu positioned against it. */
  overlay?: ReactNode;
  /** Above the text: `AttachmentChips`. */
  attachments?: ReactNode;
  /** Usually a `ComposerTextarea`. */
  textarea: ReactNode;
  /** At the right end of the text's last line: send or stop. */
  trailing?: ReactNode;
  /** The row under the text: add, pickers, send. Omitted, there is no row. */
  footer?: ReactNode;
  className?: string;
}) {
  return (
    <form
      className={cn(
        "border-border relative composer-glass focus-within:ring-ring/50 flex flex-col rounded-2xl border shadow-sm focus-within:ring-2",
        "light:border-border-strong light:shadow-raised light:rounded-[14px] light:focus-within:border-ring light:focus-within:ring-ring light:focus-within:ring-1",
        raised && "@2xl:shadow-md light:@2xl:shadow-raised",
        className,
      )}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {overlay}
      {attachments}

      {/* One line to start, growing as it fills; send stays at the
          right end of the last line. */}
      <div className="flex items-end gap-2 px-4 pt-3.5 pb-1.5">
        {textarea}
        {trailing}
      </div>
      {footer && <div className="flex min-w-0 items-center gap-x-0.5 px-2 pb-2">{footer}</div>}
    </form>
  );
}

/** The hairline between the composer's pickers, as in a toolbar. */
export function ComposerDivider() {
  return <span aria-hidden className="bg-border mx-1 hidden h-4 w-px shrink-0 @md:block" />;
}

/**
 * How the text is set. On a phone it is the chosen Mobile font size, like every
 * field (`globals.css`); the writing layer behind it must match.
 */
export const COMPOSER_TEXT = "px-0 py-1.5 text-base md:text-sm";

/**
 * The composer's text box: borderless inside the shell's ring, one line to
 * start, and growing with its content (`useAutoGrowTextarea`).
 */
export function ComposerTextarea({
  ref,
  value,
  panelHeight = 0,
  className,
  layer,
  layerRef,
  ...props
}: Omit<ComponentProps<"textarea">, "ref" | "value"> & {
  ref?: RefObject<HTMLTextAreaElement | null>;
  value: string;
  /** The height of the panel it sits in: how tall it may grow (`composerMaxLines`). 0 for the default cap. */
  panelHeight?: number;
  /** Drawn around the box, in the same frame (`WritingLayer`). */
  layer?: ReactNode;
  /** The layer's copy of the text: kept on the box's width and scroll, and given room. */
  layerRef?: RefObject<HTMLDivElement | null>;
}) {
  const own = useRef<HTMLTextAreaElement | null>(null);
  const target = ref ?? own;
  useAutoGrowTextarea(target, value, panelHeight, layerRef);
  const field = (
    <textarea
      ref={target}
      value={value}
      rows={MIN_COMPOSER_LINES}
      {...props}
      {...(layerRef ? { onScroll: () => alignLayer(target.current, layerRef.current) } : {})}
      className={cn(
        COMPOSER_TEXT,
        "placeholder:text-muted-foreground min-w-0 flex-1 resize-none border-0 bg-transparent focus:outline-none disabled:opacity-60",
        // Over the layer, which is drawn behind it.
        layer !== undefined && "relative",
        className,
      )}
    />
  );
  if (layer === undefined) return field;
  return (
    <div className="relative flex min-w-0 flex-1">
      {layer}
      {field}
    </div>
  );
}

/** A scrollbar narrows the box's lines, and scrolling moves them: the layer's follow. */
function alignLayer(box: HTMLTextAreaElement | null, layer: HTMLDivElement | null): void {
  if (!box || !layer) return;
  layer.style.width = `${box.clientWidth}px`;
  layer.scrollTop = box.scrollTop;
}

/**
 * Grows a textarea with its content, up to what the panel can spare.
 *
 * Driven by `value` rather than by the keydown handler, so every way the
 * text can change is covered -- Shift+Enter, typing, pasting, and the reset
 * to one line after a send -- instead of only the keystrokes we thought to
 * intercept. The height is cleared before measuring because `scrollHeight`
 * reports the content's height *or* the box's, whichever is larger: a box
 * already held open at ten lines would otherwise never report shrinking.
 */
export function useAutoGrowTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  panelHeight: number,
  layerRef?: RefObject<HTMLDivElement | null>,
) {
  const grow = useCallback(() => {
    const el = ref.current;
    if (!el) return;

    el.style.height = "auto";

    // Read the real line height rather than assuming one: the font and
    // leading come from Tailwind classes, and hardcoding a pixel count here
    // would silently drift the moment `text-sm` changes.
    const styles = getComputedStyle(el);
    const lineHeight = Number.parseFloat(styles.lineHeight) || 20;
    // `box-sizing: border-box` is set globally, so the height we assign
    // includes padding and borders while `scrollHeight` excludes the borders.
    const chrome =
      Number.parseFloat(styles.paddingTop) +
      Number.parseFloat(styles.paddingBottom) +
      Number.parseFloat(styles.borderTopWidth) +
      Number.parseFloat(styles.borderBottomWidth);
    const min = lineHeight * MIN_COMPOSER_LINES + chrome;
    const max = lineHeight * composerMaxLines(panelHeight, lineHeight) + chrome;

    // The floor keeps an empty composer the size it has always been, rather
    // than collapsing to a single line the moment this effect takes over.
    // A gray suggestion can need more lines than what is typed.
    const content = Math.max(el.scrollHeight, layerRef?.current?.scrollHeight ?? 0);
    el.style.height = `${Math.min(Math.max(content, min), max)}px`;
    // Only scrolls once it has stopped growing, so the caret stays reachable
    // past the tenth line.
    el.style.overflowY = content > max ? "auto" : "hidden";
    alignLayer(el, layerRef?.current ?? null);
  }, [ref, panelHeight, layerRef]);
  useEffect(grow, [grow, value]);
  // What the layer suggests comes and goes with the text unchanged.
  useEffect(() => {
    const layer = layerRef?.current;
    if (!layer) return;
    const observer = new MutationObserver(grow);
    observer.observe(layer, { childList: true, characterData: true, subtree: true });
    const resized = new ResizeObserver(() => alignLayer(ref.current, layer));
    if (ref.current) resized.observe(ref.current);
    return () => {
      observer.disconnect();
      resized.disconnect();
    };
  }, [grow, ref, layerRef]);
}
