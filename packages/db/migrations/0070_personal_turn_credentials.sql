ALTER TABLE "workspaces" ALTER COLUMN "credential_policy" SET DEFAULT 'member';--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "queued_credential_user_id" uuid;--> statement-breakpoint
ALTER TABLE "threads" ADD CONSTRAINT "threads_queued_credential_user_id_users_id_fk" FOREIGN KEY ("queued_credential_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
UPDATE "workspaces" SET "credential_policy" = 'member' WHERE "credential_policy" <> 'member';
