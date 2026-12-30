import { KeyRoundIcon } from "lucide-react"

/** `@{ENV-NAME}` in a message: the variable's name, marked as a secret. */
export function EnvRefChip({ name }: { name: string }) {
  return (
    <span
      data-testid="env-ref"
      title={`Environment variable ${name}. The AI sees the name, never the value.`}
      className="bg-muted text-foreground inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 align-baseline font-mono text-[0.85em] leading-5"
    >
      <KeyRoundIcon aria-hidden className="text-muted-foreground size-3 shrink-0" />
      <span className="truncate">{name}</span>
    </span>
  )
}
