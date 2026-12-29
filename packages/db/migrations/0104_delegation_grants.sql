CREATE TABLE "delegation_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" text NOT NULL,
	"owner_user_id" uuid,
	"project_id" uuid,
	"project_name" text,
	"access" text DEFAULT 'strict' NOT NULL,
	"ask_each_time" boolean DEFAULT true NOT NULL,
	"remote_approval" boolean DEFAULT false NOT NULL,
	"max_concurrent" integer DEFAULT 1 NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "abilities" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "delegation_grants" ADD CONSTRAINT "delegation_grants_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delegation_grants_node_idx" ON "delegation_grants" USING btree ("node_id");