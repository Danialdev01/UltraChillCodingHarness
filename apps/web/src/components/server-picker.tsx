"use client";

import * as React from "react";
import { ServerIcon, TriangleAlertIcon } from "lucide-react";

import { HELPER } from "@/components/form-dialog";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

/**
 * Which server a new workspace goes on (plan10 D2), and optionally a backup
 * server that keeps a copy (plan10 G). Cards are ranked by the server
 * (D1), best first, with the top one chosen. With only this server there is
 * nothing to choose and nothing is drawn.
 */

export interface ServerChoice {
  id: string;
  name: string;
  local: boolean;
  online: boolean;
  status: string;
  availability: "always_on" | "intermittent";
  capacity: { diskTotal: number; diskFree: number; memTotal: number; memFree: number } | null;
  reasons: string[];
  blocked: string | null;
}

export interface Placement {
  primaryNodeId: string;
  secondaryNodeId: string | null;
}

async function fetchChoices(role: "primary" | "secondary", primary?: string): Promise<ServerChoice[]> {
  const query = new URLSearchParams({ role, ...(primary ? { primary } : {}) });
  const response = await fetch(`/api/nodes/choices?${query}`, { credentials: "include" });
  if (!response.ok) return [];
  return ((await response.json()) as { choices: ServerChoice[] }).choices;
}

function gb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 1 : 0)} GB`;
}

function Bar({ label, used, total }: { label: string; used: number; total: number }) {
  const fraction = total > 0 ? Math.min(1, Math.max(0, used / total)) : 0;
  return (
    <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
      <span className="w-11 shrink-0">{label}</span>
      <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden>
        <span className={cn("block h-full rounded-full", fraction > 0.9 ? "bg-warning" : "bg-primary")} style={{ width: `${fraction * 100}%` }} />
      </span>
      <span className="w-16 shrink-0 text-right tabular-nums">{gb(total - used)} free</span>
    </div>
  );
}

export function ServerCard({ choice, selected, onSelect, name }: { choice: ServerChoice; selected: boolean; onSelect: () => void; name: string }) {
  const disabled = Boolean(choice.blocked);
  return (
    <label
      className={cn(
        // relative keeps the sr-only radio inside the card, so focusing it
        // scrolls the card into view rather than an overflow-hidden ancestor.
        "relative flex cursor-pointer flex-col gap-1.5 rounded-lg border p-2.5",
        selected ? "border-(--fd-accent) bg-(--fd-hover)" : "border-(--fd-border) hover:border-(--fd-border-hover)",
        disabled && "cursor-not-allowed",
      )}
    >
      <span className="flex items-center gap-2">
        <input type="radio" name={name} className="sr-only" checked={selected} disabled={disabled} onChange={onSelect} />
        <span className={cn("size-2 shrink-0 rounded-full", choice.online ? "bg-success" : "bg-muted-foreground")} aria-label={choice.online ? "online" : "offline"} />
        <ServerIcon className="size-3.5 text-muted-foreground" aria-hidden />
        <span className={cn("truncate text-[13px] font-medium", disabled ? "text-(--fd-text-disabled)" : "text-(--fd-text)")}>{choice.name}</span>
        {choice.local && <span className="text-[11px] text-muted-foreground">this server</span>}
        <span className="ml-auto shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
          {choice.availability === "always_on" ? "Always on" : "Sometimes off"}
        </span>
      </span>
      {choice.capacity && (
        <span className="flex flex-col gap-1">
          <Bar label="Disk" used={choice.capacity.diskTotal - choice.capacity.diskFree} total={choice.capacity.diskTotal} />
          <Bar label="Memory" used={choice.capacity.memTotal - choice.capacity.memFree} total={choice.capacity.memTotal} />
        </span>
      )}
      {choice.blocked && <span className="text-[11.5px] text-muted-foreground">{choice.blocked}</span>}
      {!choice.blocked && choice.availability === "intermittent" && (
        <span className="flex items-center gap-1 text-[11.5px] text-warning">
          <TriangleAlertIcon className="size-3" aria-hidden />
          This computer may be off; the workspace is unavailable while it is.
        </span>
      )}
    </label>
  );
}

export function ServerPicker({ value, onChange, disabled }: { value: Placement | null; onChange: (placement: Placement | null) => void; disabled?: boolean }) {
  const [primaries, setPrimaries] = React.useState<ServerChoice[] | null>(null);
  const [secondaries, setSecondaries] = React.useState<ServerChoice[]>([]);
  const [mirror, setMirror] = React.useState(false);

  React.useEffect(() => {
    let live = true;
    void fetchChoices("primary").then((choices) => {
      if (!live) return;
      setPrimaries(choices);
      const best = choices.find((c) => !c.blocked);
      // One server only: nothing to choose, and the workspace goes on it.
      onChange(choices.length > 1 && best ? { primaryNodeId: best.id, secondaryNodeId: null } : null);
    });
    return () => {
      live = false;
    };
    // Once per dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const primaryId = value?.primaryNodeId ?? null;
  React.useEffect(() => {
    if (!mirror || !primaryId) {
      setSecondaries([]);
      if (value?.secondaryNodeId) onChange({ primaryNodeId: primaryId!, secondaryNodeId: null });
      return;
    }
    let live = true;
    void fetchChoices("secondary", primaryId).then((choices) => {
      if (!live) return;
      setSecondaries(choices);
      const best = choices.find((c) => !c.blocked);
      onChange({ primaryNodeId: primaryId, secondaryNodeId: best?.id ?? null });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mirror, primaryId]);

  if (!primaries || primaries.length <= 1) return null;
  const usableBackups = secondaries.filter((c) => !c.blocked);

  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled}>
      <legend className="mb-1 text-[12px] font-medium text-(--fd-text-label)">Server</legend>
      <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
        {primaries.map((choice) => (
          <ServerCard
            key={choice.id}
            name="workspace-server"
            choice={choice}
            selected={choice.id === primaryId}
            onSelect={() => onChange({ primaryNodeId: choice.id, secondaryNodeId: null })}
          />
        ))}
      </div>
      <label className="mt-1 flex items-center gap-2 text-[12.5px] text-(--fd-text)">
        <Switch checked={mirror} onCheckedChange={setMirror} disabled={disabled} />
        Keep a copy on a backup server
      </label>
      {mirror && (
        <div className="flex flex-col gap-1.5">
          {usableBackups.length === 0 ? (
            <p className={HELPER}>No other always-on server has room for a copy.</p>
          ) : (
            secondaries.map((choice) => (
              <ServerCard
                key={choice.id}
                name="workspace-backup-server"
                choice={choice}
                selected={choice.id === value?.secondaryNodeId}
                onSelect={() => primaryId && onChange({ primaryNodeId: primaryId, secondaryNodeId: choice.id })}
              />
            ))
          )}
          <p className={HELPER}>If the server stops, the workspace carries on from the backup copy.</p>
        </div>
      )}
    </fieldset>
  );
}
