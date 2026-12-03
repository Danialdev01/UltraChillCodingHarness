ALTER TABLE "users" ADD COLUMN "is_server_admin" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "access" jsonb DEFAULT '{}'::jsonb NOT NULL;