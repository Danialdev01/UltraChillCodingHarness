ALTER TABLE "agent_profiles" ADD COLUMN "warmup_cron" text;--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD COLUMN "warmup_timezone" text;--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD COLUMN "warmup_last_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD COLUMN "warmup_last_ok" boolean;--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD COLUMN "warmup_last_error" text;