ALTER TABLE "turns" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "tool_calls" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "tool_errors" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "turns_created_idx" ON "turns" USING btree ("created_at");