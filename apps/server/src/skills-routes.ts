import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { userSkills, type Database } from "@ucch/db";
import {
  MAX_SKILLS,
  SKILL_BODY_MAX,
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME_PATTERN,
  parseSkillMd,
  skillSlug,
} from "@ucch/protocol/plain";
import { ResearchRequest, type ResearchMessage } from "./skill-research.js";
import { listSkills, skillCount } from "./skills.js";

/**
 * Settings → Skills.
 *
 *   GET    /api/account/skills              the list, without bodies
 *   GET    /api/account/skills/:id          one, with its body, for the editor
 *   POST   /api/account/skills              a new one: fields, or a SKILL.md
 *   PUT    /api/account/skills/:id          name, description, body
 *   PATCH  /api/account/skills/:id/enabled  on or off
 *   DELETE /api/account/skills/:id
 *   POST   /api/account/skills/research     the scout: one answer to a conversation
 *
 * The person is always the session's; a skill id that is someone else's
 * reads as not found. A turn reads the enabled ones itself (`skills.ts`), so
 * nothing here has to tell a running session: the next turn sees the change.
 */

export interface SkillRouteDeps {
  db: Database;
  principal(request: FastifyRequest): Promise<{ userId: string } | null>;
  /**
   * The scout's answer to a conversation (`skill-research.ts`), on the
   * person's summary agent; which harness answered, and whether it could
   * search the web. Absent: the scout is not offered.
   */
  research?(
    userId: string,
    messages: ResearchMessage[],
    signal: AbortSignal,
  ): Promise<{ text: string; harness: "claude" | "codex" | "native"; web: boolean }>;
}

const Name = z
  .string()
  .trim()
  .regex(SKILL_NAME_PATTERN, "Use lower-case letters, digits and hyphens, starting with a letter or digit (at most 48).");
const Description = z
  .string()
  .trim()
  .min(1, "Say when the AI should use this skill.")
  .max(SKILL_DESCRIPTION_MAX, `Keep the description to ${SKILL_DESCRIPTION_MAX} characters.`);
const Body = z
  .string()
  .trim()
  .min(1, "Write the skill's instructions.")
  .max(SKILL_BODY_MAX, `Keep the instructions under ${SKILL_BODY_MAX / 1024} KB.`);

const Fields = z.object({ name: Name, description: Description, body: Body });
const Import = z.object({
  skillMd: z.string().max(SKILL_BODY_MAX + 4096, "That SKILL.md is too large."),
  /** The file's name, for a SKILL.md whose frontmatter names nothing. */
  fileName: z.string().max(255).optional(),
});
const Enabled = z.object({ enabled: z.boolean() });
const Id = z.object({ id: z.string().uuid() });

const isUniqueViolation = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "23505";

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
  const { db } = deps;

  app.get("/api/account/skills", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    return { skills: await listSkills(db, principal.userId), limit: MAX_SKILLS, starters };
  });

  app.get("/api/account/skills/:id", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const params = Id.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: "That skill does not exist." });
    const [row] = await db
      .select()
      .from(userSkills)
      .where(and(eq(userSkills.id, params.data.id), eq(userSkills.userId, principal.userId)))
      .limit(1);
    if (!row) return reply.code(404).send({ error: "That skill does not exist." });
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      body: row.body,
      enabled: row.enabled,
      updatedAt: row.updatedAt.toISOString(),
    };
  });

  app.post("/api/account/skills", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const body = request.body as Record<string, unknown> | undefined;
    let fields: z.infer<typeof Fields>;
    if (body && typeof body.skillMd === "string") {
      const parsed = Import.safeParse(body);
      if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });
      const read = fromSkillMd(parsed.data);
      if ("error" in read) return reply.code(400).send({ error: read.error });
      fields = read;
    } else {
      const parsed = Fields.safeParse(body);
      if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });
      fields = parsed.data;
    }
    if ((await skillCount(db, principal.userId)) >= MAX_SKILLS) {
      return reply.code(409).send({ error: `You can keep at most ${MAX_SKILLS} skills. Delete one first.` });
    }
    try {
      const [row] = await db
        .insert(userSkills)
        .values({ userId: principal.userId, ...fields })
        .returning({ id: userSkills.id, name: userSkills.name });
      return reply.code(201).send(row);
    } catch (error) {
      if (isUniqueViolation(error)) return reply.code(409).send({ error: `You already have a skill called ${fields.name}.` });
      throw error;
    }
  });

  app.put("/api/account/skills/:id", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const params = Id.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: "That skill does not exist." });
    const parsed = Fields.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });
    try {
      const rows = await db
        .update(userSkills)
        .set({ ...parsed.data, updatedAt: new Date() })
        .where(and(eq(userSkills.id, params.data.id), eq(userSkills.userId, principal.userId)))
        .returning({ id: userSkills.id });
      if (rows.length === 0) return reply.code(404).send({ error: "That skill does not exist." });
      return { ok: true };
    } catch (error) {
      if (isUniqueViolation(error)) return reply.code(409).send({ error: `You already have a skill called ${parsed.data.name}.` });
      throw error;
    }
  });

  app.patch("/api/account/skills/:id/enabled", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const params = Id.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: "That skill does not exist." });
    const parsed = Enabled.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "enabled must be true or false." });
    const rows = await db
      .update(userSkills)
      .set({ enabled: parsed.data.enabled, updatedAt: new Date() })
      .where(and(eq(userSkills.id, params.data.id), eq(userSkills.userId, principal.userId)))
      .returning({ id: userSkills.id });
    if (rows.length === 0) return reply.code(404).send({ error: "That skill does not exist." });
    return { ok: true, enabled: parsed.data.enabled };
  });

  app.post(
    "/api/account/skills/research",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const principal = await deps.principal(request);
      if (!principal) return reply.code(401).send({ error: "unauthorized" });
      if (!deps.research) return reply.code(503).send({ error: "The skill scout is not available on this server." });
      const parsed = ResearchRequest.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });
      // A closed tab stops the CLI rather than leaving it to finish for nobody.
      const controller = new AbortController();
      // (The response's close, not the request's: that fires once the body is read.)
      reply.raw.on("close", () => {
        if (!reply.raw.writableEnded) controller.abort();
      });
      try {
        return await deps.research(principal.userId, parsed.data.messages, controller.signal);
      } catch (error) {
        return reply.code(502).send({ error: error instanceof Error ? error.message : "The scout could not answer." });
      }
    },
  );

  app.delete("/api/account/skills/:id", async (request, reply) => {
    const principal = await deps.principal(request);
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const params = Id.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: "That skill does not exist." });
    const rows = await db
      .delete(userSkills)
      .where(and(eq(userSkills.id, params.data.id), eq(userSkills.userId, principal.userId)))
      .returning({ id: userSkills.id });
    if (rows.length === 0) return reply.code(404).send({ error: "That skill does not exist." });
    return { ok: true };
  });
}
