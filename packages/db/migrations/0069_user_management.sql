CREATE TABLE "user_registration_links" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "user_registration_links_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN "credential_user_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "password_username" text;--> statement-breakpoint
ALTER TABLE "threads" ADD CONSTRAINT "threads_credential_user_id_users_id_fk" FOREIGN KEY ("credential_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_password_username_unique" UNIQUE("password_username");