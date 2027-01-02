ALTER TABLE "projects" ADD COLUMN "stage" text DEFAULT 'ongoing' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "stage_position" real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "project_type" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "description" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "goal" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "link_label" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "link_url" text;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "role" text;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "orchestrator_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "staff_state" text;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "staff_report" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "threads_orchestrator_unique" ON "threads" USING btree ("project_id") WHERE "threads"."role" = 'orchestrator';--> statement-breakpoint
CREATE INDEX "threads_staff_idx" ON "threads" USING btree ("orchestrator_thread_id") WHERE "threads"."orchestrator_thread_id" is not null;