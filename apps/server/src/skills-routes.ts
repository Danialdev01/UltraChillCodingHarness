import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  MAX_SKILLS,
  SKILL_BODY_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME_PATTERN,
  parseSkillMd,
  skillSlug,
  triggerProblem,
} from "@ucch/protocol/plain";
import type { SkillAuditor } from "./skill-audit.js";
import { SkillConflict, sourceOf, type SkillLibrary } from "./skill-folders.js";
import { extraFiles, hashOf, listSkills, type SkillStore } from "./skills.js";

/**
 * Settings → Skills.
 *
 *   GET    /api/account/skills              the list, without bodies
 *   GET    /api/account/skills/:id          one, with its body and files
 *   POST   /api/account/skills              a new one: fields, or a SKILL.md
 *   PUT    /api/account/skills/:id          name, description, body, trigger, usage mode
 *   PATCH  /api/account/skills/:id/enabled  on or off
 *   DELETE /api/account/skills/:id          the skill and its folder
 *   POST   /api/account/skills/:id/approve  use a flagged one anyway, as it is now
 *   POST   /api/account/skills/:id/audit    audit it again
 *   POST   /api/account/skills/audit-all
 *   PUT    /api/account/skill-usage         auto or permission, unless a skill says
 *   POST   /api/account/skills/chat         the session skills are built in
 *
 * The person is always the session's; a skill id that is someone else's
 * reads as not found. A turn reads the skills itself, so nothing here has to
 * tell a running session: the next turn sees the change.
 */

export interface SkillRouteDeps {
  store: SkillStore;
  library: Pick<SkillLibrary, "create" | "update" | "remove" | "chat">;
  auditor: Pick<SkillAuditor, "queue">;
  principal(request: FastifyRequest): Promise<{ userId: string } | null>;
  /** Why this person may not chat (a server admin's limit), or null. */
  chatRefusal?(userId: string): Promise<string | null>;
}

const Name = z
  .string()
  .trim()
  .regex(SKILL_NAME_PATTERN, "Use lower-case letters, digits and hyphens, starting with a letter or digit (at most 48).");
// One line, as SKILL.md's frontmatter keeps it.
const Description = z
  .string()
  .transform((v) => v.replace(/\s+/g, " ").trim())
  .pipe(
    z
      .string()
      .min(1, "Say when the AI should use this skill.")
      .max(SKILL_DESCRIPTION_MAX, `Keep the description to ${SKILL_DESCRIPTION_MAX} characters.`),
  );
const Body = z
  .string()
  .transform((v) => v.replace(/\r\n/g, "\n").replaceAll("\0", "").trim())
  .pipe(z.string().min(1, "Write the skill's instructions.").max(SKILL_BODY_MAX, `Keep the instructions under ${SKILL_BODY_MAX / 1024} KB.`));
const Trigger = z
  .string()
  .trim()
  .toLowerCase()
  .superRefine((word, ctx) => {
    const problem = triggerProblem(word);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  })
  .nullable();
const Mode = z.enum(["auto", "permission"]);

const Fields = z.object({ name: Name, description: Description, body: Body });
const Created = Fields.extend({ trigger: Trigger.optional(), usageMode: Mode.nullable().optional() });
const Saved = Fields.extend({ trigger: Trigger, usageMode: Mode.nullable() });
const Import = z.object({
  skillMd: z.string().max(SKILL_BODY_MAX + 4096, "That SKILL.md is too large."),
  /** The file's name, for a SKILL.md whose frontmatter names nothing. */
  fileName: z.string().max(255).optional(),
});
const Enabled = z.object({ enabled: z.boolean() });
const Approve = z.object({ contentHash: z.string().min(1).max(128) });
const Usage = z.object({ mode: Mode });
const Id = z.object({ id: z.string().uuid() });

const isUniqueViolation = (error: unknown) => {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "23505" || e?.cause?.code === "23505";
};

const firstIssue = (error: z.ZodError) => error.issues[0]?.message ?? "Invalid skill.";

/** A SKILL.md read into the three fields, or why it cannot be. */
function fromSkillMd(input: z.infer<typeof Import>): z.infer<typeof Fields> | { error: string } {
  const parsed = parseSkillMd(input.skillMd);
  const fileStem = input.fileName?.replace(/\.md$/i, "").replace(/^SKILL$/i, "") ?? "";
  const name = skillSlug(parsed.name ?? fileStem);
  if (!name) return { error: "That SKILL.md has no name: add `name:` to its frontmatter." };
  if (!parsed.description) return { error: "That SKILL.md has no description: add `description:` to its frontmatter." };
  const checked = Fields.safeParse({ name, description: parsed.description, body: parsed.body });
  return checked.success ? checked.data : { error: firstIssue(checked.error) };
}

const starters = ["verify-before-done", "systematic-debugging", "write-plan", "execute-plan"].map((name) => {
  const skillMd = readFileSync(new URL(`./starter-skills/${name}/SKILL.md`, import.meta.url), "utf8");
  const fields = fromSkillMd({ skillMd });
  if ("error" in fields || fields.name !== name) throw new Error(`Invalid starter skill: ${name}`);
  return { name, description: fields.description, skillMd };
});

export function registerSkillRoutes(app: FastifyInstance, deps: SkillRouteDeps): void {
  const { store, library, auditor } = deps;

  const person = async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = await deps.principal(request);
    if (!principal) void reply.code(401).send({ error: "unauthorized" });
    return principal;
  };
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "That skill does not exist." });
  /** The caller's own skill by the route's id, or null once the reply says why not. */
  const own = async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = await person(request, reply);
    if (!principal) return null;
    const params = Id.safeParse(request.params);
    const skill = params.success ? await store.byId(principal.userId, params.data.id) : null;
    if (!skill) void notFound(reply);
    return skill;
  };
  const conflict = (reply: FastifyReply, error: unknown) => {
    if (error instanceof SkillConflict) return reply.code(409).send({ error: error.message });
    if (isUniqueViolation(error)) return reply.code(409).send({ error: "That name or trigger word is already taken." });
    throw error;
  };

  app.get("/api/account/skills", async (request, reply) => {
    const principal = await person(request, reply);
    if (!principal) return reply;
    const [skills, usageMode] = await Promise.all([listSkills(store, principal.userId), store.userMode(principal.userId)]);
    return { skills, limit: MAX_SKILLS, starters, usageMode };
  });

  app.get("/api/account/skills/:id", async (request, reply) => {
    const row = await own(request, reply);
    if (!row) return reply;
    const files = await store.files(row.id);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      body: row.body,
      enabled: row.enabled,
      updatedAt: row.updatedAt.toISOString(),
      trigger: row.trigger,
      usageMode: row.usageMode,
      auditStatus: row.auditStatus,
      findings: row.findings,
      contentHash: hashOf(row, files),
      files: extraFiles(files).map((f) => ({ path: f.path, size: Buffer.byteLength(f.content, f.binary ? "base64" : "utf8"), binary: f.binary })),
    };
  });

  app.post("/api/account/skills", async (request, reply) => {
    const principal = await person(request, reply);
    if (!principal) return reply;
    const body = request.body as Record<string, unknown> | undefined;
    let fields: z.infer<typeof Created>;
    let source: string | null = null;
    if (body && typeof body.skillMd === "string") {
      const parsed = Import.safeParse(body);
      if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });
      // A trigger the file declares is never taken: that is the person's to set.
      const read = fromSkillMd(parsed.data);
      if ("error" in read) return reply.code(400).send({ error: read.error });
      fields = read;
      source = sourceOf(parsed.data.skillMd);
    } else {
      const parsed = Created.safeParse(body);
      if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });
      fields = parsed.data;
    }
    try {
      const made = await library.create(principal.userId, fields, source);
      return reply.code(201).send({ id: made.id, name: made.name });
    } catch (error) {
      return conflict(reply, error);
    }
  });

  app.put("/api/account/skills/:id", async (request, reply) => {
    const skill = await own(request, reply);
    if (!skill) return reply;
    const parsed = Saved.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });
    try {
      return (await library.update(skill.userId, skill.id, parsed.data)) ? { ok: true } : notFound(reply);
    } catch (error) {
      return conflict(reply, error);
    }
  });

  app.patch("/api/account/skills/:id/enabled", async (request, reply) => {
    const skill = await own(request, reply);
    if (!skill) return reply;
    const parsed = Enabled.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "enabled must be true or false." });
    await store.update(skill.id, { enabled: parsed.data.enabled, updatedAt: new Date() });
    return { ok: true, enabled: parsed.data.enabled };
  });

  app.delete("/api/account/skills/:id", async (request, reply) => {
    const skill = await own(request, reply);
    if (!skill) return reply;
    return (await library.remove(skill.userId, skill.id)) ? { ok: true } : notFound(reply);
  });

  app.post("/api/account/skills/:id/approve", async (request, reply) => {
    const skill = await own(request, reply);
    if (!skill) return reply;
    const parsed = Approve.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "contentHash is required." });
    const changed = () => reply.code(409).send({ error: "The skill changed since you looked at it. Review it again." });
    if (parsed.data.contentHash !== hashOf(skill, await store.files(skill.id))) return changed();
    const written = await store.update(
      skill.id,
      { auditStatus: "approved", contentHash: parsed.data.contentHash },
      { expect: { contentHash: skill.contentHash } },
    );
    return written ? { ok: true } : changed();
  });

  const limited = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

  app.post("/api/account/skills/:id/audit", limited, async (request, reply) => {
    const skill = await own(request, reply);
    if (!skill) return reply;
    auditor.queue(skill.userId, skill.id);
    return { ok: true };
  });

  app.post("/api/account/skills/audit-all", limited, async (request, reply) => {
    const principal = await person(request, reply);
    if (!principal) return reply;
    const skills = await store.list(principal.userId);
    for (const skill of skills) auditor.queue(principal.userId, skill.id);
    return { ok: true, queued: skills.length };
  });

  app.put("/api/account/skill-usage", async (request, reply) => {
    const principal = await person(request, reply);
    if (!principal) return reply;
    const parsed = Usage.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "mode is auto or permission." });
    await store.setUserMode(principal.userId, parsed.data.mode);
    return { usageMode: parsed.data.mode };
  });

  app.post("/api/account/skills/chat", limited, async (request, reply) => {
    const principal = await person(request, reply);
    if (!principal) return reply;
    const refusal = await deps.chatRefusal?.(principal.userId);
    if (refusal) return reply.code(403).send({ error: refusal });
    try {
      return await library.chat(principal.userId);
    } catch (error) {
      request.log.error({ err: error }, "could not open the skills chat");
      return reply.code(500).send({ error: "Could not open the Skills chat. Try again." });
    }
  });
}
