import type { CloudFetch, CloudResponse } from "./cloud-session.js";

/**
 * "Import to cloud": the shell carries a local project to the person's cloud
 * account, because only it can speak to both servers. The cloud holds the
 * git credentials and creates, fills and clones the repository; the local
 * server commits, bundles and repoints `origin`.
 *
 * Each step's outcome is kept, so trying again goes on from the step that
 * failed and never makes a second repository. Kept in memory: closing UCCH
 * forgets an import under way.
 */

export interface ImportInput {
  accountId: string;
  owner: string;
  repo: string;
  private: boolean;
  workspaceId: string;
  name: string;
  /** Empty for none. */
  projectKey: string;
  /** From the check the person was shown. */
  fingerprint: string;
  replaceRemote: boolean;
  includeSecrets: boolean;
}

export const IMPORT_STEPS = ["repo", "commit", "upload", "push", "remote", "clone", "key"] as const;
export type ImportStep = (typeof IMPORT_STEPS)[number];

export interface ImportState {
  step: ImportStep | "done";
  running: boolean;
  /** 0 to 1 while uploading. */
  uploaded: number;
  error: string | null;
  /** The host already has a repository of that name: nothing was changed, choose another. */
  nameTaken: boolean;
  /** Made on the host, so its name can no longer be changed. */
  repoUrl: string | null;
  /** Not in the way of the project, but worth saying. */
  notes: string[];
}

interface Job extends ImportState {
  input: ImportInput;
  bundle: { file: string; size: number; branch: string } | null;
  importId: string | null;
  chunkBytes: number;
  project: { hash: string } | null;
  workspaceHash: string | null;
}

export interface CloudImportDeps {
  cloud: CloudFetch;
  local: CloudFetch;
  /** Part of the bundle the local server wrote. */
  read(file: string, offset: number, length: number): Promise<Buffer>;
  wait?(ms: number): Promise<void>;
}

const HASH = /^[a-z0-9]{6,40}$/i;
const JSON_TYPE = { "content-type": "application/json" };

class StepError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function answer<T>(response: CloudResponse, fallback: string): Promise<T> {
  const body = (await response.json().catch(() => null)) as (T & { error?: unknown }) | null;
  if (!response.ok || !body) throw new StepError(typeof body?.error === "string" ? body.error : `${fallback} (HTTP ${response.status})`, response.status);
  return body;
}

export class CloudImports {
  readonly #jobs = new Map<string, Job>();

  constructor(private readonly deps: CloudImportDeps) {}

  /** What the dialog offers, or null when the cloud server is too old to import. */
  async options(): Promise<{ accounts: unknown[]; workspaces: { id: string; name: string }[] } | null> {
    const supported = await this.deps.cloud("/api/project-imports");
    if (supported.status === 404) return null;
    await answer(supported, "Your cloud account did not answer");
    const [accounts, boot] = await Promise.all([
      this.deps.cloud("/api/git/accounts", { timeoutMs: 30_000 }).then((r) => answer<{ accounts: unknown[] }>(r, "Could not read your git accounts")),
      this.deps.cloud("/api/bootstrap").then((r) => answer<{ workspaces: { id: string; name: string; archived?: boolean; permissions?: string[] }[] }>(r, "Could not read your workspaces")),
    ]);
    return {
      accounts: accounts.accounts,
      workspaces: boot.workspaces.filter((w) => !w.archived && w.permissions?.includes("project.create")).map(({ id, name }) => ({ id, name })),
    };
  }

  async owners(accountId: string): Promise<unknown[]> {
    const response = await this.deps.cloud(`/api/git/accounts/${encodeURIComponent(accountId)}/owners`, { timeoutMs: 30_000 });
    return (await answer<{ owners: unknown[] }>(response, "Could not read where you can create repositories")).owners;
  }

  async check(project: string): Promise<unknown> {
    return answer(await this.deps.local(`/api/native/import/${this.#hash(project)}`, { timeoutMs: 120_000 }), "Could not check the project");
  }

  state(project: string): ImportState | null {
    const job = this.#jobs.get(project);
    return job ? view(job) : null;
  }

  /** Starts an import, or goes on with one that failed. Answers at once; `state` follows it. */
  start(project: string, input: ImportInput): ImportState {
    this.#hash(project);
    const prior = this.#jobs.get(project);
    if (prior?.running) return view(prior);
    // What is already on the host stays as it was asked for.
    const job: Job =
      prior && prior.step !== "done" && prior.repoUrl
        ? { ...prior, input: { ...prior.input, fingerprint: input.fingerprint, replaceRemote: input.replaceRemote, includeSecrets: input.includeSecrets } }
        : { step: "repo", running: true, uploaded: 0, error: null, nameTaken: false, repoUrl: null, notes: [], input, bundle: null, importId: null, chunkBytes: 0, project: null, workspaceHash: null };
    Object.assign(job, { running: true, error: null, nameTaken: false });
    this.#jobs.set(project, job);
    void this.#run(project, job);
    return view(job);
  }

  /** Whether any import is under way. */
  get running(): boolean {
    return [...this.#jobs.values()].some((job) => job.running);
  }

  /** Forgets every import: they belong to the server being left. */
  clear(): void {
    this.#jobs.clear();
  }

  /** Forgets an import that is not running: the next one starts afresh. */
  async reset(project: string): Promise<void> {
    const job = this.#jobs.get(project);
    if (!job || job.running) return;
    this.#jobs.delete(project);
    if (job.importId) await this.deps.cloud(`/api/project-imports/${job.importId}`, { method: "DELETE" }).catch(() => {});
  }

  /** The cloud page of a finished import. */
  projectPath(project: string): string | null {
    const job = this.#jobs.get(project);
    return job?.project && job.workspaceHash && HASH.test(job.project.hash) && HASH.test(job.workspaceHash) ? `/${job.workspaceHash}/p/${job.project.hash}` : null;
  }

  #hash(project: string): string {
    if (typeof project !== "string" || !HASH.test(project)) throw new Error("Unknown project");
    return project;
  }

  async #run(project: string, job: Job): Promise<void> {
    const run = { repo: this.#repo, commit: this.#commit, upload: this.#upload, push: this.#push, remote: this.#remote, clone: this.#clone, key: this.#key };
    try {
      while (job.step !== "done") {
        const next: ImportStep | "done" = IMPORT_STEPS[IMPORT_STEPS.indexOf(job.step) + 1] ?? "done";
        await run[job.step].call(this, job, project);
        job.step = next;
      }
      job.input = { ...job.input, projectKey: "" };
    } catch (error) {
      job.error = error instanceof Error ? error.message : String(error);
      if (error instanceof StepError && error.status === 404 && job.importId && (job.step === "upload" || job.step === "push" || job.step === "clone")) {
        // The cloud restarted and lost the upload. Pushing the same history again changes nothing.
        job.importId = null;
        job.step = "upload";
      }
    }
    job.running = false;
  }

  /** First, so a name already taken stops the import before anything here has changed. */
  async #repo(job: Job): Promise<void> {
    const { accountId, owner, repo, private: hidden } = job.input;
    const response = await this.deps.cloud(`/api/git/accounts/${encodeURIComponent(accountId)}/repos`, {
      method: "POST",
      headers: JSON_TYPE,
      body: JSON.stringify({ owner, name: repo, private: hidden, autoInit: false }),
      timeoutMs: 60_000,
    });
    try {
      job.repoUrl = (await answer<{ repo: { cloneUrl: string } }>(response, "Could not create the repository")).repo.cloneUrl;
    } catch (error) {
      // A refused token is a 422 as well; only the host's words tell them apart.
      job.nameTaken = error instanceof StepError && error.status === 422 && /name/i.test(error.message);
      throw error;
    }
  }

  async #commit(job: Job, project: string): Promise<void> {
    const { fingerprint, replaceRemote, includeSecrets } = job.input;
    const response = await this.deps.local(`/api/native/import/${project}/prepare`, {
      method: "POST",
      headers: JSON_TYPE,
      body: JSON.stringify({ fingerprint, replaceRemote, includeSecrets }),
      timeoutMs: 20 * 60_000,
    });
    job.bundle = await answer(response, "Could not commit the project");
  }

  async #upload(job: Job): Promise<void> {
    const { file, size, branch } = job.bundle!;
    if (!job.importId) {
      const started = await this.deps.cloud("/api/project-imports", {
        method: "POST",
        headers: JSON_TYPE,
        body: JSON.stringify({ workspaceId: job.input.workspaceId, accountId: job.input.accountId, url: job.repoUrl, branch, size }),
      });
      const { id, chunkBytes } = await answer<{ id: string; chunkBytes: number }>(started, "The cloud did not take the import");
      job.importId = id;
      job.chunkBytes = chunkBytes;
    }
    const path = `/api/project-imports/${job.importId}`;
    // What arrived before a dropped connection is not sent again.
    let { received } = await answer<{ received: number }>(await this.deps.cloud(path), "The upload could not go on");
    while (received < size) {
      const body = await this.deps.read(file, received, Math.min(job.chunkBytes, size - received));
      const sent = await this.deps.cloud(`${path}/bundle?offset=${received}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body, timeoutMs: 10 * 60_000 });
      ({ received } = await answer<{ received: number }>(sent, "The upload stopped"));
      job.uploaded = received / size;
    }
  }

  /** Follows one of the cloud's long steps to its end. A lost connection is asked again, not taken for a failure. */
  async #follow(job: Job, during: string): Promise<{ stage: string; error: string | null; project: { hash: string } | null }> {
    const wait = this.deps.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    let lost = 0;
    for (;;) {
      await wait(1000);
      const response = await this.deps.cloud(`/api/project-imports/${job.importId}`).catch(() => null);
      if (!response || response.status >= 500) {
        if (++lost > 60) throw new Error("The connection to your cloud account was lost. Try again to go on.");
        continue;
      }
      lost = 0;
      const now = await answer<{ stage: string; error: string | null; project: { hash: string } | null }>(response, "The import could not be followed");
      if (now.stage !== during) return now;
    }
  }

  async #push(job: Job): Promise<void> {
    await answer(await this.deps.cloud(`/api/project-imports/${job.importId}/push`, { method: "POST" }), "The cloud could not push the project");
    const result = await this.#follow(job, "pushing");
    if (result.stage === "uploading") throw new Error(result.error ?? "The repository did not accept the push.");
  }

  async #remote(job: Job, project: string): Promise<void> {
    const response = await this.deps.local(`/api/native/import/${project}/finish`, { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ url: job.repoUrl }), timeoutMs: 60_000 });
    await answer(response, "Could not change the project's remote");
  }

  async #clone(job: Job): Promise<void> {
    const path = `/api/project-imports/${job.importId}/project`;
    await answer(await this.deps.cloud(path, { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ name: job.input.name }), timeoutMs: 60_000 }), "The cloud could not create the project");
    const result = await this.#follow(job, "cloning");
    if (!result.project) throw new Error(result.error ?? "The cloud could not create the project.");
    job.project = result.project;
    if (result.error) job.notes.push(result.error);
    const boot = await this.deps.cloud("/api/bootstrap").then((r) => r.json()).catch(() => null) as { workspaces?: { id: string; hash: string }[] } | null;
    job.workspaceHash = boot?.workspaces?.find((w) => w.id === job.input.workspaceId)?.hash ?? null;
  }

  /** The project is there by now, so a key that could not be set is a note, not a failure. */
  async #key(job: Job): Promise<void> {
    void this.deps.cloud(`/api/project-imports/${job.importId}`, { method: "DELETE" }).catch(() => {});
    const { projectKey } = job.input;
    if (!projectKey) return;
    const response = await this.deps.cloud(`/api/projects/${job.project!.hash}/env/project-key`, { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ projectKey }) }).catch(() => null);
    if (response?.ok) return;
    const body = (await response?.json().catch(() => null)) as { code?: string } | null | undefined;
    job.notes.push(
      body?.code === "already_configured"
        ? "This project already had a project key, so it was kept. Unlock it with that key, not the new one."
        : "The project key could not be set. Set it in the cloud project under Manage.",
    );
  }
}

function view(job: Job): ImportState {
  const { step, running, uploaded, error, nameTaken, repoUrl, notes } = job;
  return { step, running, uploaded, error, nameTaken, repoUrl, notes: [...notes] };
}
