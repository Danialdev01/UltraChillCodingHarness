ALTER TABLE "workspaces" ADD COLUMN "backup_settings" jsonb;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "backup_passphrase_encrypted" text;