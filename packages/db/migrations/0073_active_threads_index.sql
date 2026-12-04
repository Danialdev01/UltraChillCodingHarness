DROP INDEX "threads_running_idx";--> statement-breakpoint
CREATE INDEX "threads_running_idx" ON "threads" USING btree ("project_id") WHERE "threads"."status" in ('running', 'queued', 'cancelling');