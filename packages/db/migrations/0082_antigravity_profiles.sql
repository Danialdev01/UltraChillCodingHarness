ALTER TABLE "agent_profiles" DROP CONSTRAINT IF EXISTS "agent_profiles_provider_check";--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_provider_check" CHECK ("provider" IN ('claude', 'codex', 'antigravity'));
