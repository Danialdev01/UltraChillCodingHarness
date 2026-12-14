ALTER TABLE "turns" ADD COLUMN "tool_result_bytes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "tool_raw_bytes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "captured_outputs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "captured_bytes" integer DEFAULT 0 NOT NULL;