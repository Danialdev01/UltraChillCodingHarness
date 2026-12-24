"use client";

import { GIT_PROVIDERS, GIT_PROVIDER_LABELS } from "@ucch/protocol/plain";
import type { GitAccount, GitProvider } from "@ucch/protocol";

import { FOCUS } from "@/components/form-dialog";
import { GitProviderMark as ProviderMark } from "@/components/git-provider-mark";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * The hosts a repository can be created on, side by side.
 *
 * Every host is shown; choosing one that is not connected says where to
 * connect it.
 */
export function HostChoice({
  hosts,
  value,
  onChange,
  disabled,
  labelledBy,
}: {
  /** Null until read. */
  hosts: GitAccount[] | null;
  value: GitProvider;
  onChange: (provider: GitProvider) => void;
  disabled?: boolean;
  labelledBy: string;
}) {
  if (hosts === null) {
    return (
      <div className="grid grid-cols-3 gap-1.5">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-[34px] rounded-[8px]" />
        ))}
      </div>
    );
  }

  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="grid grid-cols-3 gap-1.5">
      {GIT_PROVIDERS.map((provider) => {
        const checked = provider === value;
        return (
          <button
            key={provider}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={disabled}
            onClick={() => onChange(provider)}
            className={cn(
              "flex h-[34px] min-w-0 items-center rounded-[8px] border border-(--fd-border) bg-(--fd-field) px-2.5 text-left transition-[border-color,box-shadow,background-color] disabled:cursor-not-allowed disabled:opacity-60",
              FOCUS,
              checked
                ? "border-(--fd-accent) bg-(--fd-accent-tint) ring-[3px] ring-(--fd-ring-soft)"
                : "enabled:hover:border-(--fd-border-hover)",
            )}
          >
            <span className="flex items-center gap-1.5 text-[12px] font-medium text-(--fd-text)">
              <ProviderMark provider={provider} className="size-3.5 shrink-0" />
              {GIT_PROVIDER_LABELS[provider]}
            </span>
          </button>
        );
      })}
    </div>
  );
}
