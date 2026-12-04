"use client";

import * as React from "react";
import { ArchiveRestoreIcon, FileArchiveIcon, LockIcon, ShieldCheckIcon } from "lucide-react";

import { Callout, FIELD, FormDialog, FormDialogFooter, FormField, HELPER, Optional } from "@/components/form-dialog";
import { ServerPicker, type Placement } from "@/components/server-picker";
import { ApiError } from "@/lib/connect-api";
import { importBackup, inspectBackup, type ImportManifest, type ImportReport } from "@/lib/backups-api";
import { cn } from "@/lib/utils";

type Step =
  | { kind: "pick" }
  | { kind: "inspected"; manifest: ImportManifest; hasSecrets: boolean }
  | { kind: "duplicate"; manifest: ImportManifest; hasSecrets: boolean; existing: { id: string; name: string } }
  | { kind: "done"; report: ImportReport };

/**
 * Importing a workspace from a `.ucchws` backup (plan10 H3, H5): choose the
 * file, see what is in it, choose the server it goes on, give the passphrase
 * when its secrets are sealed, then a report of what came back and what
 * needs doing by hand.
 */
export function ImportWorkspaceDialog({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (workspace: { id: string; hash: string }) => void;
}) {
  const [file, setFile] = React.useState<File | null>(null);
  const [step, setStep] = React.useState<Step>({ kind: "pick" });
  const [name, setName] = React.useState("");
  const [passphrase, setPassphrase] = React.useState("");
  const [placement, setPlacement] = React.useState<Placement | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) return;
    setFile(null);
    setStep({ kind: "pick" });
    setName("");
    setPassphrase("");
    setError(null);
  }, [open]);

  async function choose(next: File | null) {
    setFile(next);
    setError(null);
    setStep({ kind: "pick" });
    if (!next) return;
    setBusy(true);
    try {
      const { manifest, hasSecrets } = await inspectBackup(next);
      setStep({ kind: "inspected", manifest, hasSecrets });
      setName(manifest.workspace.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function run(onDuplicate?: "replace" | "keep_both") {
    if (!file || (step.kind !== "inspected" && step.kind !== "duplicate")) return;
    setBusy(true);
    setError(null);
    try {
      const { report } = await importBackup(file, {
        targetNodeId: placement?.primaryNodeId ?? "local",
        secondaryNodeId: placement?.secondaryNodeId ?? null,
        ...(name.trim() && name.trim() !== step.manifest.workspace.name ? { name: name.trim() } : {}),
        ...(passphrase ? { passphrase } : {}),
        ...(onDuplicate ? { onDuplicate } : {}),
      });
      setStep({ kind: "done", report });
    } catch (e) {
      if (e instanceof ApiError && e.code === "DUPLICATE_IMPORT") {
        const existing = (e as ApiError & { existing?: { id: string; name: string } }).existing;
        setStep({ kind: "duplicate", manifest: step.manifest, hasSecrets: step.hasSecrets, existing: existing ?? { id: "", name: "an earlier import" } });
      } else {
        setError(e instanceof ApiError && e.code === "WRONG_PASSPHRASE" ? "That passphrase does not open this backup's secrets. Nothing was imported." : e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusy(false);
    }
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (step.kind === "done") {
      onOpenChange(false);
      onImported({ id: step.report.workspaceId, hash: step.report.workspaceHash });
      return;
    }
    if (step.kind === "duplicate") return;
    void run();
  }

  const ready = step.kind === "inspected" || step.kind === "done";
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      busy={busy}
      icon={ArchiveRestoreIcon}
      title="Import a workspace"
      description="Bring back a workspace from a .ucchws backup, on this server or another."
      onSubmit={submit}
      footer={
        <FormDialogFooter
          hint={step.kind === "done" ? "Imported" : "Nothing is changed until you import"}
          hintIcon={ShieldCheckIcon}
          busy={busy}
          disabled={!ready}
        >
          {step.kind === "done" ? "Open workspace" : busy ? (step.kind === "pick" ? "Checking file" : "Importing…") : "Import"}
        </FormDialogFooter>
      }
    >
      {step.kind === "done" ? (
        <ImportResult report={step.report} />
      ) : (
        <>
          <FormField label="Backup file" htmlFor="import-file" error={step.kind === "pick" ? error : null} helper="A .ucchws file from Workspace settings → Backups, or the export command.">
            <input
              id="import-file"
              type="file"
              accept=".ucchws,application/zip"
              className={cn(FIELD, "py-1")}
              disabled={busy}
              onChange={(e) => void choose(e.target.files?.[0] ?? null)}
            />
          </FormField>

          {step.kind !== "pick" && (
            <>
              <Callout icon={FileArchiveIcon} accent>
                <strong>{step.manifest.workspace.name}</strong> from {step.manifest.sourceNode.name}, exported{" "}
                {new Date(step.manifest.exportedAt).toLocaleString()} by UCCH {step.manifest.ucchVersion}.{" "}
                {Object.entries(step.manifest.counts)
                  .filter(([, n]) => n > 0)
                  .map(([k, n]) => `${n} ${k}`)
                  .join(", ") || "Empty"}
                .
              </Callout>

              <FormField label="Name" htmlFor="import-name">
                <input id="import-name" className={FIELD} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} disabled={busy} />
              </FormField>

              {step.hasSecrets ? (
                <FormField
                  label={
                    <>
                      Passphrase <Optional />
                    </>
                  }
                  htmlFor="import-passphrase"
                  error={step.kind === "inspected" ? error : null}
                  helper="Restores the API keys, project secrets and connections sealed in the backup. Without it they are left out."
                >
                  <input id="import-passphrase" type="password" autoComplete="off" className={FIELD} value={passphrase} onChange={(e) => setPassphrase(e.target.value)} disabled={busy} />
                </FormField>
              ) : (
                <Callout icon={LockIcon}>This backup has no secrets in it: add API keys and connections again after importing.</Callout>
              )}

              {step.kind === "duplicate" && (
                <div className="flex flex-col gap-2 rounded-[8px] border border-(--fd-border-subtle) px-3 py-2.5">
                  <p className="text-[12px] text-(--fd-text-label)">
                    This backup was already imported as <strong>{step.existing.name}</strong>.
                  </p>
                  <div className="flex gap-2">
                    <button type="button" disabled={busy} onClick={() => void run("replace")} className="h-7 rounded-[6px] border border-(--fd-border-field) px-2.5 text-[12px] font-medium text-(--fd-text-label) hover:bg-(--fd-cancel-hover)">
                      Replace it
                    </button>
                    <button type="button" disabled={busy} onClick={() => void run("keep_both")} className="h-7 rounded-[6px] border border-(--fd-border-field) px-2.5 text-[12px] font-medium text-(--fd-text-label) hover:bg-(--fd-cancel-hover)">
                      Keep both
                    </button>
                  </div>
                  {error && <p role="alert" className="text-destructive text-[11.5px]">{error}</p>}
                </div>
              )}

              {open && <ServerPicker value={placement} onChange={setPlacement} disabled={busy} />}
            </>
          )}
        </>
      )}
    </FormDialog>
  );
}

function ImportResult({ report }: { report: ImportReport }) {
  return (
    <div className="flex flex-col gap-3 text-[12px] text-(--fd-text-muted)">
      <p className="text-(--fd-text-label)">
        <strong>{report.workspaceName}</strong> is back: {report.projects.length} projects, {report.knowledgeDocuments} knowledge documents, {report.notes} notes and {report.resourceFiles} resource files.
      </p>
      {report.projects.length > 0 && (
        <div>
          <p className={HELPER}>Projects clone their repositories again:</p>
          <ul className="mt-1 flex flex-col gap-0.5">
            {report.projects.map((p) => (
              <li key={p.name}>
                {p.name} — {p.status === "cloning" ? "cloning" : p.status === "empty" ? "empty (no repository)" : `failed: ${p.error ?? "unknown"}`}
                {p.gitAccount ? ` (sign in to git account “${p.gitAccount}”)` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
      {report.members.length > 0 && (
        <p>
          Members: {report.members.filter((m) => m.outcome === "added").length} added, {report.members.filter((m) => m.outcome === "invited").length} invited by email
          {report.members.some((m) => m.outcome === "skipped") ? `, ${report.members.filter((m) => m.outcome === "skipped").length} skipped` : ""}.
        </p>
      )}
      <p>{report.secrets === "restored" ? "Secrets restored." : report.secrets === "skipped_no_passphrase" ? "Secrets left out: no passphrase was given." : "The backup had no secrets."}</p>
      {report.skipped.length > 0 && (
        <div>
          <p className={HELPER}>To do by hand:</p>
          <ul className="mt-1 list-disc pl-4">
            {report.skipped.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
