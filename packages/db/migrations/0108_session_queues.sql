CREATE TABLE "session_queues" (
	"thread_id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"items" jsonb NOT NULL,
	"messages" jsonb,
	"agent" jsonb NOT NULL,
	"started_by_user_id" uuid NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"sent_after" integer,
	"reason" text,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "session_queues" ADD CONSTRAINT "session_queues_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_queues" ADD CONSTRAINT "session_queues_started_by_user_id_users_id_fk" FOREIGN KEY ("started_by_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;