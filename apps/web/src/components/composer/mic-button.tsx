"use client";

import { Loader2Icon, MicIcon, MicOffIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { VoiceState } from "@/lib/use-voice-input";
import { cn } from "@/lib/utils";

/**
 * The mic beside the plus. One click starts dictation into the draft at
 * the caret, and a second stops it. Where the browser cannot recognise
 * speech itself, the clip is sent to the server after stop, and a spinner
 * shows until the text comes back.
 */
export function MicButton({
  state,
  unavailable,
  disabled,
  onClick,
}: {
  state: VoiceState;
  /** Why dictation cannot work here. The button stays, and a click says why. */
  unavailable: string | null;
  disabled: boolean;
  onClick: () => void;
}) {
  const listening = state === "listening";
  const label = listening
    ? "Stop dictating"
    : state === "transcribing"
      ? "Transcribing…"
      : unavailable
        ? `Dictation unavailable: ${unavailable}`
        : "Dictate";
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className={cn(
        "text-muted-foreground hover:text-foreground relative size-8 rounded-full",
        listening && "bg-ucch-active-bg text-ucch-active hover:text-ucch-active",
      )}
      disabled={(disabled && !listening) || state === "transcribing"}
      onClick={onClick}
      aria-pressed={listening}
      title={label}
    >
      {state === "transcribing" ? (
        <Loader2Icon className="animate-spin" />
      ) : (
        unavailable ? <MicOffIcon /> : <MicIcon className={cn(listening && "animate-pulse")} />
      )}
      <span className="sr-only">{label}</span>
    </Button>
  );
}
