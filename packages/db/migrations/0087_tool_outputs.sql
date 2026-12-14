CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE TABLE "tool_output_chunks" (
	"output_id" text NOT NULL,
	"ord" integer NOT NULL,
	"first_line" integer NOT NULL,
	"body" text NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple', "body")) STORED,
	CONSTRAINT "tool_output_chunks_output_id_ord_pk" PRIMARY KEY("output_id","ord")
);
--> statement-breakpoint
CREATE TABLE "tool_outputs" (
	"id" text PRIMARY KEY NOT NULL,
	"thread_id" uuid NOT NULL,
	"turn_id" uuid,
	"tool" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"bytes" integer NOT NULL,
	"lines" integer NOT NULL,
	"stored_bytes" integer NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tool_output_chunks" ADD CONSTRAINT "tool_output_chunks_output_id_tool_outputs_id_fk" FOREIGN KEY ("output_id") REFERENCES "public"."tool_outputs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_outputs" ADD CONSTRAINT "tool_outputs_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_outputs" ADD CONSTRAINT "tool_outputs_turn_id_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."turns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tool_output_chunks_tsv_idx" ON "tool_output_chunks" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "tool_output_chunks_trgm_idx" ON "tool_output_chunks" USING gin ("body" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "tool_outputs_thread_idx" ON "tool_outputs" USING btree ("thread_id","created_at");