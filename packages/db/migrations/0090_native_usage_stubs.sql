CREATE TABLE "device_usage_days" (
	"node_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"day" date NOT NULL,
	"model" text NOT NULL,
	"project_key" text NOT NULL,
	"project_name" text,
	"requests" integer DEFAULT 0 NOT NULL,
	"input_tokens" double precision DEFAULT 0 NOT NULL,
	"output_tokens" double precision DEFAULT 0 NOT NULL,
	"cache_read_tokens" double precision DEFAULT 0 NOT NULL,
	"cache_write_tokens" double precision DEFAULT 0 NOT NULL,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"time_spent_ms" double precision DEFAULT 0 NOT NULL,
	"sessions" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_usage_days_node_id_day_model_project_key_pk" PRIMARY KEY("node_id","day","model","project_key")
);
--> statement-breakpoint
CREATE TABLE "native_project_stubs" (
	"node_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"remote_control" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "native_project_stubs_node_id_project_id_pk" PRIMARY KEY("node_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "device_usage_days" ADD CONSTRAINT "device_usage_days_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_usage_days" ADD CONSTRAINT "device_usage_days_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "native_project_stubs" ADD CONSTRAINT "native_project_stubs_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_usage_days_user_day_idx" ON "device_usage_days" USING btree ("user_id","day");