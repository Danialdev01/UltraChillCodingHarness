CREATE TABLE "sync_conflicts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"path" text NOT NULL,
	"conflict_path" text NOT NULL,
	"node_id" text NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution" text
);
--> statement-breakpoint
CREATE TABLE "sync_event_uploads" (
	"origin_node_id" text NOT NULL,
	"local_seq" bigint NOT NULL,
	"thread_id" uuid NOT NULL,
	"seq" integer,
	"epoch" integer NOT NULL,
	"branch_turn_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_event_uploads_origin_node_id_local_seq_pk" PRIMARY KEY("origin_node_id","local_seq")
);
--> statement-breakpoint
ALTER TABLE "project_file_versions" ADD COLUMN "mtime" bigint;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "sync_archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "runner_state" jsonb;--> statement-breakpoint
ALTER TABLE "sync_conflicts" ADD CONSTRAINT "sync_conflicts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_event_uploads" ADD CONSTRAINT "sync_event_uploads_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sync_conflicts_copy_idx" ON "sync_conflicts" USING btree ("project_id","conflict_path");--> statement-breakpoint
CREATE INDEX "sync_conflicts_open_idx" ON "sync_conflicts" USING btree ("project_id") WHERE "sync_conflicts"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "sync_event_uploads_thread_idx" ON "sync_event_uploads" USING btree ("thread_id","seq");