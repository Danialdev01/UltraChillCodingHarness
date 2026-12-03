ALTER TABLE "workspaces" ALTER COLUMN "credential_policy" SET DEFAULT 'either';--> statement-breakpoint
-- Every workspace on the old default lets its members choose. Nobody's turns move: under
-- `either` a session started without a choice still runs on its starter's own subscription.
UPDATE "workspaces" SET "credential_policy" = 'either' WHERE "credential_policy" = 'member';
