ALTER TABLE "placement_cleanups" ALTER COLUMN "scope" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "placement_generation" integer DEFAULT 1 NOT NULL;