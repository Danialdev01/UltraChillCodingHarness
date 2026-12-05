ALTER TABLE "project_tasks" ADD COLUMN "labels" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "due_date" date;