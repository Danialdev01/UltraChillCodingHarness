CREATE TABLE "skill_uses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"thread_id" uuid,
	"used_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "skill_uses" ADD CONSTRAINT "skill_uses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_uses" ADD CONSTRAINT "skill_uses_skill_id_user_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."user_skills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "skill_uses_user_idx" ON "skill_uses" USING btree ("user_id","used_at");--> statement-breakpoint
CREATE INDEX "skill_uses_skill_idx" ON "skill_uses" USING btree ("skill_id","used_at");