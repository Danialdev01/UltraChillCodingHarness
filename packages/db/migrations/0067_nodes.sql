CREATE TABLE "credential_sync" (
	"subject" text NOT NULL,
	"provider" text NOT NULL,
	"dir_name" text NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"content_sha256" text DEFAULT '' NOT NULL,
	"expires_at" timestamp with time zone,
	"lease_node_id" text,
	"lease_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credential_sync_subject_provider_dir_name_pk" PRIMARY KEY("subject","provider","dir_name")
);
--> statement-breakpoint
CREATE TABLE "node_credential_cache" (
	"node_id" text NOT NULL,
	"subject" text NOT NULL,
	"provider" text NOT NULL,
	"dir_name" text NOT NULL,
	"version" bigint NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_credential_cache_node_id_subject_provider_dir_name_pk" PRIMARY KEY("node_id","subject","provider","dir_name")
);
--> statement-breakpoint
CREATE TABLE "node_join_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"name" text NOT NULL,
	"availability" text DEFAULT 'always_on' NOT NULL,
	"labels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"node_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_join_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"hostname" text,
	"os" text,
	"arch" text,
	"public_key" text,
	"status" text DEFAULT 'active' NOT NULL,
	"availability" text DEFAULT 'always_on' NOT NULL,
	"labels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"version" text,
	"capabilities" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"capacity" jsonb,
	"direct_url" text,
	"last_seen_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nodes_public_key_unique" UNIQUE("public_key")
);
--> statement-breakpoint
-- plan10 A3: main itself is the node every existing workspace already lives on.
INSERT INTO "nodes" ("id", "name", "status", "availability") VALUES ('local', 'This server', 'active', 'always_on') ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
CREATE TABLE "workspace_backups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid,
	"workspace_name" text NOT NULL,
	"source_node_id" text,
	"target" text NOT NULL,
	"path" text NOT NULL,
	"size" bigint DEFAULT 0 NOT NULL,
	"sha256" text DEFAULT '' NOT NULL,
	"format_version" integer DEFAULT 1 NOT NULL,
	"encrypted" boolean DEFAULT false NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "workspace_replicas" (
	"workspace_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"role" text NOT NULL,
	"state" text DEFAULT 'syncing' NOT NULL,
	"journal_seq" bigint DEFAULT 0 NOT NULL,
	"lag_bytes" bigint DEFAULT 0 NOT NULL,
	"last_synced_at" timestamp with time zone,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_replicas_workspace_id_node_id_pk" PRIMARY KEY("workspace_id","node_id")
);
--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD COLUMN "storage_node_id" text;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD COLUMN "blob_key" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "primary_node_id" text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "secondary_node_id" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "redundancy" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "generation" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "placement_state" text DEFAULT 'ok' NOT NULL;--> statement-breakpoint
ALTER TABLE "node_credential_cache" ADD CONSTRAINT "node_credential_cache_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_join_tokens" ADD CONSTRAINT "node_join_tokens_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_join_tokens" ADD CONSTRAINT "node_join_tokens_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_backups" ADD CONSTRAINT "workspace_backups_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_backups" ADD CONSTRAINT "workspace_backups_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_replicas" ADD CONSTRAINT "workspace_replicas_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_replicas" ADD CONSTRAINT "workspace_replicas_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "node_join_tokens_expires_idx" ON "node_join_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "nodes_status_idx" ON "nodes" USING btree ("status");--> statement-breakpoint
CREATE INDEX "workspace_backups_workspace_idx" ON "workspace_backups" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "workspace_replicas_node_idx" ON "workspace_replicas" USING btree ("node_id");--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_primary_node_id_nodes_id_fk" FOREIGN KEY ("primary_node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_secondary_node_id_nodes_id_fk" FOREIGN KEY ("secondary_node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspaces_primary_node_idx" ON "workspaces" USING btree ("primary_node_id");--> statement-breakpoint
-- plan10 A3: each existing workspace's one copy is its primary, on `local`, already in sync.
INSERT INTO "workspace_replicas" ("workspace_id", "node_id", "role", "state", "last_synced_at")
SELECT "id", 'local', 'primary', 'in_sync', now() FROM "workspaces"
ON CONFLICT DO NOTHING;
