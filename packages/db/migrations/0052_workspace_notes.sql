CREATE TABLE "note_links" (
	"source_id" uuid NOT NULL,
	"target_id" uuid,
	"target_title" text DEFAULT '' NOT NULL,
	"kind" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "note_tags" (
	"note_id" uuid NOT NULL,
	"tag" text NOT NULL,
	CONSTRAINT "note_tags_note_id_tag_pk" PRIMARY KEY("note_id","tag")
);
--> statement-breakpoint
CREATE TABLE "resource_index" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"store_id" text NOT NULL,
	"key" text NOT NULL,
	"size" bigint DEFAULT 0 NOT NULL,
	"version" text DEFAULT '' NOT NULL,
	"media_type" text DEFAULT 'application/octet-stream' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"text_chars" integer DEFAULT 0 NOT NULL,
	"pages" integer,
	"search_text" text DEFAULT '' NOT NULL,
	"summary" text,
	"summary_source" text,
	"summary_hash" text,
	"search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce("key", '')), 'A') || setweight(to_tsvector('simple', coalesce("summary", '')), 'A') || setweight(to_tsvector('simple', coalesce("search_text", '')), 'B')) STORED,
	"indexed_at" timestamp with time zone
);
--> statement-breakpoint
DROP INDEX "notes_project_root_idx";--> statement-breakpoint
ALTER TABLE "notes" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "summary_source" text;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "summary_hash" text;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce("title", '')), 'A') || setweight(to_tsvector('simple', left(coalesce("search_text", ''), 200000)), 'B')) STORED;--> statement-breakpoint
ALTER TABLE "note_links" ADD CONSTRAINT "note_links_source_id_notes_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_links" ADD CONSTRAINT "note_links_target_id_notes_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_tags" ADD CONSTRAINT "note_tags_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_index" ADD CONSTRAINT "resource_index_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "note_links_source_idx" ON "note_links" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "note_links_target_idx" ON "note_links" USING btree ("target_id");--> statement-breakpoint
CREATE INDEX "note_links_title_idx" ON "note_links" USING btree ("target_title");--> statement-breakpoint
CREATE INDEX "note_tags_tag_idx" ON "note_tags" USING btree ("tag");--> statement-breakpoint
CREATE UNIQUE INDEX "resource_index_key_idx" ON "resource_index" USING btree ("workspace_id","store_id","key");--> statement-breakpoint
CREATE INDEX "resource_index_search_idx" ON "resource_index" USING gin ("search_vector");--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notes_workspace_parent_idx" ON "notes" USING btree ("workspace_id","parent_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "notes_workspace_root_idx" ON "notes" USING btree ("workspace_id") WHERE "notes"."parent_id" is null and "notes"."workspace_id" is not null;--> statement-breakpoint
CREATE INDEX "notes_search_idx" ON "notes" USING gin ("search_vector");--> statement-breakpoint
CREATE UNIQUE INDEX "notes_project_root_idx" ON "notes" USING btree ("project_id") WHERE "notes"."parent_id" is null and "notes"."project_id" is not null;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_one_owner" CHECK (num_nonnulls("notes"."project_id", "notes"."workspace_id") = 1);