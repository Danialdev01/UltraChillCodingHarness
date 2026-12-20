CREATE TABLE "run_features" (
	"run_id" uuid NOT NULL,
	"feature_id" text NOT NULL,
	"title" text NOT NULL,
	"category" text DEFAULT 'platform' NOT NULL,
	"priority" integer DEFAULT 2 NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"acceptance" jsonb DEFAULT '{"commands":[],"browser":false}'::jsonb NOT NULL,
	"requires" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"evidence" jsonb,
	"notes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"claim_checkpoint" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_features_run_id_feature_id_pk" PRIMARY KEY("run_id","feature_id")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"thread_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"created_by_user_id" uuid,
	"goal" text NOT NULL,
	"status" text DEFAULT 'planning' NOT NULL,
	"wait_reason" text,
	"resume_at" timestamp with time zone,
	"wait_detail" text,
	"budget" jsonb NOT NULL,
	"spent" jsonb DEFAULT '{"seconds":0,"costUsd":0,"sessions":0}'::jsonb NOT NULL,
	"session_index" integer DEFAULT 0 NOT NULL,
	"session_open" boolean DEFAULT false NOT NULL,
	"session_started_at" timestamp with time zone,
	"session_turn_id" uuid,
	"last_progress_at" timestamp with time zone,
	"stalled_sessions" integer DEFAULT 0 NOT NULL,
	"last_tree" text,
	"last_checkpoint" text,
	"context_policy" text DEFAULT 'auto' NOT NULL,
	"evaluate" text DEFAULT 'end' NOT NULL,
	"auto_approve" boolean DEFAULT false NOT NULL,
	"pending_proposals" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"checkpoints_pruned_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "run_features" ADD CONSTRAINT "run_features_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_thread_idx" ON "runs" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "runs_project_idx" ON "runs" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_live_thread_idx" ON "runs" USING btree ("thread_id") WHERE status in ('planning', 'running', 'waiting', 'paused');