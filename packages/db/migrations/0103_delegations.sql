CREATE TABLE "delegations" (
	"id" uuid NOT NULL,
	"role" text NOT NULL,
	"kind" text NOT NULL,
	"agent_run_id" text,
	"thread_id" uuid,
	"project_id" uuid,
	"owner_user_id" uuid,
	"peer_node_id" text,
	"peer_name" text,
	"remote_thread_id" text,
	"remote_hash" text,
	"state" text NOT NULL,
	"access" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"base_sha" text,
	"result_sha" text,
	"cursor" integer DEFAULT -1 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"reason" text,
	"error" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"acked_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delegations_id_role_pk" PRIMARY KEY("id","role")
);
--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_agent_run_id_agent_runs_id_fk" FOREIGN KEY ("agent_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delegations_thread_idx" ON "delegations" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "delegations_run_idx" ON "delegations" USING btree ("agent_run_id");--> statement-breakpoint
CREATE INDEX "delegations_project_idx" ON "delegations" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "delegations_open_idx" ON "delegations" USING btree ("role","state");