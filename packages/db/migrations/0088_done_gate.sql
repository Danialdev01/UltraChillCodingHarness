ALTER TABLE "projects" ADD COLUMN "done_gate" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "gate_rounds" integer;--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "gate_passed" boolean;