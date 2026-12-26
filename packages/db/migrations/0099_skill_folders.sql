CREATE TABLE "skill_grants" (
	"thread_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	CONSTRAINT "skill_grants_thread_id_skill_id_pk" PRIMARY KEY("thread_id","skill_id")
);
--> statement-breakpoint
CREATE TABLE "user_skill_files" (
	"skill_id" uuid NOT NULL,
	"path" text NOT NULL,
	"content" text NOT NULL,
	"binary" boolean DEFAULT false NOT NULL,
	CONSTRAINT "user_skill_files_skill_id_path_pk" PRIMARY KEY("skill_id","path")
);
--> statement-breakpoint
ALTER TABLE "user_skills" ADD COLUMN "trigger" text;--> statement-breakpoint
ALTER TABLE "user_skills" ADD COLUMN "usage_mode" text;--> statement-breakpoint
-- Skills the person already had keep working; new ones start unaudited.
ALTER TABLE "user_skills" ADD COLUMN "audit_status" text DEFAULT 'passed' NOT NULL;--> statement-breakpoint
ALTER TABLE "user_skills" ALTER COLUMN "audit_status" SET DEFAULT 'pending';--> statement-breakpoint
ALTER TABLE "user_skills" ADD COLUMN "audit_findings" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "user_skills" ADD COLUMN "content_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "skill_usage_mode" text DEFAULT 'auto' NOT NULL;--> statement-breakpoint
ALTER TABLE "skill_grants" ADD CONSTRAINT "skill_grants_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_grants" ADD CONSTRAINT "skill_grants_skill_id_user_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."user_skills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_skill_files" ADD CONSTRAINT "user_skill_files_skill_id_user_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."user_skills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_skills_trigger_idx" ON "user_skills" USING btree ("user_id","trigger");