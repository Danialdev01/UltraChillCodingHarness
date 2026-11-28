CREATE TABLE "server_settings" (
	"id" text PRIMARY KEY DEFAULT 'server' NOT NULL,
	"resources" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "inflight" jsonb;