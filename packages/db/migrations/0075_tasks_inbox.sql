-- Tasks belong to a person (`/task`), not to one project's board: an idea
-- may have no workspace or project yet, and carries its own assignee and
-- schedule. Existing cards are filed under their project's workspace, owned
-- by the project's creator, with their stages renamed.
ALTER TABLE "project_tasks" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_tasks" ALTER COLUMN "stage" SET DEFAULT 'inbox';--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "created_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "assignee_kind" text;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "assignee_user_id" uuid;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "assigned_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "agent_provider" text;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "agent_model" text;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "agent_effort" text;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "run_schedule" jsonb;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "next_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "waiting_reason" text;--> statement-breakpoint
UPDATE "project_tasks" AS t
SET "workspace_id" = p."workspace_id",
    "created_by_user_id" = p."user_id"
FROM "projects" AS p
WHERE p."id" = t."project_id";--> statement-breakpoint
-- Cards the pipeline had picked up keep an agent: the project's own board
-- agent, else the owner's default. They get no schedule, so none of them
-- starts by itself after the upgrade.
UPDATE "project_tasks" AS t
SET "assignee_kind" = 'agent',
    "assigned_by_user_id" = t."created_by_user_id",
    "agent_provider" = coalesce(p."task_agent_provider", u."default_provider", 'native'),
    "agent_model" = p."task_agent_model"
FROM "projects" AS p, "users" AS u
WHERE p."id" = t."project_id"
  AND u."id" = p."user_id"
  AND t."stage" IN ('research', 'ongoing', 'verification');--> statement-breakpoint
UPDATE "project_tasks"
SET "stage" = CASE "stage"
  WHEN 'idea' THEN 'inbox'
  WHEN 'research' THEN 'planned'
  WHEN 'ongoing' THEN 'in_progress'
  WHEN 'verification' THEN 'in_review'
  ELSE "stage"
END;--> statement-breakpoint
DELETE FROM "project_tasks" WHERE "created_by_user_id" IS NULL;--> statement-breakpoint
ALTER TABLE "project_tasks" ALTER COLUMN "created_by_user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_assignee_user_id_users_id_fk" FOREIGN KEY ("assignee_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_assigned_by_user_id_users_id_fk" FOREIGN KEY ("assigned_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_tasks_creator_idx" ON "project_tasks" USING btree ("created_by_user_id","stage");--> statement-breakpoint
CREATE INDEX "project_tasks_assignee_idx" ON "project_tasks" USING btree ("assignee_user_id","stage");--> statement-breakpoint
CREATE INDEX "project_tasks_workspace_idx" ON "project_tasks" USING btree ("workspace_id","stage","position");--> statement-breakpoint
CREATE INDEX "project_tasks_due_idx" ON "project_tasks" USING btree ("stage","next_check_at") WHERE "project_tasks"."assignee_kind" = 'agent';
