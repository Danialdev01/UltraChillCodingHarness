CREATE TABLE "placement_cleanups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" uuid NOT NULL,
	"node_id" text NOT NULL,
	"roots" jsonb NOT NULL,
	"delete_after" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "node_id" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "placement_generation" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "placement_state" text DEFAULT 'ok' NOT NULL;--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "node_id" text;--> statement-breakpoint
ALTER TABLE "placement_cleanups" ADD CONSTRAINT "placement_cleanups_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "placement_cleanups_due_idx" ON "placement_cleanups" USING btree ("delete_after");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "threads" ADD CONSTRAINT "threads_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "projects_node_idx" ON "projects" USING btree ("node_id") WHERE "projects"."node_id" is not null;--> statement-breakpoint
CREATE INDEX "threads_node_idx" ON "threads" USING btree ("node_id") WHERE "threads"."node_id" is not null;