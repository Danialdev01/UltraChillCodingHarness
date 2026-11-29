CREATE TABLE "code_index_projects" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"cbm_name" text NOT NULL,
	"root_path" text NOT NULL,
	"state" text DEFAULT 'none' NOT NULL,
	"indexed_sha" text,
	"indexed_at" timestamp with time zone,
	"nodes" integer,
	"edges" integer,
	"size_bytes" bigint,
	"last_error" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "code_index_workspaces" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"cross_state" text DEFAULT 'never' NOT NULL,
	"cross_ran_at" timestamp with time zone,
	"cross_edges" integer,
	"cross_outcome" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "server_settings" ADD COLUMN "code_index" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "code_index" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "code_index_projects" ADD CONSTRAINT "code_index_projects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_index_workspaces" ADD CONSTRAINT "code_index_workspaces_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;