CREATE TABLE "project_devices" (
	"project_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"local_path" text NOT NULL,
	"state" text DEFAULT 'cloning' NOT NULL,
	"last_version" bigint DEFAULT 0 NOT NULL,
	"wsl" boolean DEFAULT false NOT NULL,
	"wsl_distro" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_devices_project_id_node_id_pk" PRIMARY KEY("project_id","node_id")
);
--> statement-breakpoint
CREATE TABLE "project_file_versions" (
	"project_id" uuid NOT NULL,
	"path" text NOT NULL,
	"vector" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sha256" text DEFAULT '' NOT NULL,
	"size" bigint DEFAULT 0 NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_file_versions_project_id_path_pk" PRIMARY KEY("project_id","path")
);
--> statement-breakpoint
ALTER TABLE "device_pairings" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "device_pairings" ADD COLUMN "device_code_hash" text;--> statement-breakpoint
ALTER TABLE "device_pairings" ADD COLUMN "public_key" text;--> statement-breakpoint
ALTER TABLE "device_pairings" ADD COLUMN "device" jsonb;--> statement-breakpoint
ALTER TABLE "device_pairings" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "device_pairings" ADD COLUMN "denied_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "device_pairings" ADD COLUMN "node_id" text;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "kind" text DEFAULT 'server' NOT NULL;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "owner_user_id" uuid;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "device_label" text;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "protocol" integer;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "app_version" text;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "shell_version" text;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "remote_control_default" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "location" text DEFAULT 'cloud' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "home_node_id" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "remote_control" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "runner_node_id" text;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "runner_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "runner_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_devices" ADD CONSTRAINT "project_devices_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_devices" ADD CONSTRAINT "project_devices_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_file_versions" ADD CONSTRAINT "project_file_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_devices_node_idx" ON "project_devices" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "project_file_versions_updated_idx" ON "project_file_versions" USING btree ("project_id","updated_at");--> statement-breakpoint
ALTER TABLE "device_pairings" ADD CONSTRAINT "device_pairings_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_home_node_id_nodes_id_fk" FOREIGN KEY ("home_node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "threads" ADD CONSTRAINT "threads_runner_node_id_nodes_id_fk" FOREIGN KEY ("runner_node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "nodes_owner_idx" ON "nodes" USING btree ("owner_user_id") WHERE "nodes"."owner_user_id" is not null;--> statement-breakpoint
CREATE INDEX "projects_home_node_idx" ON "projects" USING btree ("home_node_id") WHERE "projects"."home_node_id" is not null;--> statement-breakpoint
CREATE INDEX "threads_runner_node_idx" ON "threads" USING btree ("runner_node_id") WHERE "threads"."runner_node_id" is not null;--> statement-breakpoint
ALTER TABLE "device_pairings" ADD CONSTRAINT "device_pairings_device_code_hash_unique" UNIQUE("device_code_hash");