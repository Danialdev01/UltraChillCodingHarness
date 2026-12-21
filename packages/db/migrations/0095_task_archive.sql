ALTER TABLE "project_tasks" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "project_tasks_archive_idx" ON "project_tasks" USING btree ("completed_at") WHERE "project_tasks"."stage" = 'done' and "project_tasks"."archived_at" is null;--> statement-breakpoint
-- Tasks already in Done: their last change is the closest record of when they were completed.
UPDATE "project_tasks" SET "completed_at" = "updated_at" WHERE "stage" = 'done';
