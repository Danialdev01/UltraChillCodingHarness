"use client";

import { BlocksIcon, PaperclipIcon, PlusIcon, RepeatIcon, SparklesIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { KnowledgeModeSubmenu } from "@/components/knowledge/knowledge-picker";
import type { KnowledgeChoice } from "@/lib/knowledge-api";

/**
 * The plus under the composer.
 *
 * Files work today; the rest are named because the menu is the place a user goes looking for them, and a
 * menu that grows an item later teaches nothing about where the first one
 * lives. They are disabled rather than hidden -- "not yet" is information,
 * and an empty menu is not.
 *
 * Research and Documentation are not here: they are modes, switched with
 * `/research` and `/documentation`.
 *
 * Everything but "Upload or add files" belongs to a project session and is
 * optional: a chat that passes none of it gets a menu of that one item.
 */
export function AttachMenu({
  disabled,
  onAddFiles,
  untilDone = false,
  untilDoneBlocker = null,
  onUntilDone,
  upcoming = false,
  knowledge,
  onKnowledge,
}: {
  disabled: boolean;
  onAddFiles: () => void;
  /** "Keep going until done": the next message starts a run (plan15 L1). Shown only with `onUntilDone`. */
  untilDone?: boolean;
  /** Why a run cannot start here, or null. */
  untilDoneBlocker?: string | null;
  onUntilDone?: (on: boolean) => void;
  /** Lists Skills and Connectors, disabled, as coming. */
  upcoming?: boolean;
  /** Where the agent may look, and the bases: absent where the workspace is not known. */
  knowledge?: KnowledgeChoice;
  onKnowledge?: (next: KnowledgeChoice) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="text-muted-foreground hover:text-foreground size-8 rounded-full"
            disabled={disabled}
            title="Add to this message"
          />
        }
      >
        <PlusIcon />
        <span className="sr-only">Add to this message</span>
      </DropdownMenuTrigger>
      {/* Opens upward: the composer sits on the floor of the panel, and a
          menu dropping from it would open off-screen. */}
      <DropdownMenuContent side="top" align="start" className="w-56">
        <DropdownMenuItem onClick={onAddFiles}>
          <PaperclipIcon />
          Upload or add files
        </DropdownMenuItem>
        {onUntilDone && (
          <DropdownMenuCheckboxItem
            checked={untilDone}
            disabled={!untilDone && untilDoneBlocker !== null}
            onCheckedChange={(checked) => onUntilDone(checked)}
            title={untilDoneBlocker ?? "The message becomes a run's goal: a feature list, then session after session until every feature passes"}
          >
            <RepeatIcon />
            Keep going until done
          </DropdownMenuCheckboxItem>
        )}
        {upcoming && (
          <>
            <DropdownMenuItem disabled>
              <SparklesIcon />
              Skills
            </DropdownMenuItem>
            <DropdownMenuItem disabled>
              <BlocksIcon />
              Connectors
            </DropdownMenuItem>
          </>
        )}
        {knowledge && onKnowledge && (
          <>
            <DropdownMenuSeparator />
            <KnowledgeModeSubmenu value={knowledge} onChange={onKnowledge} />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
