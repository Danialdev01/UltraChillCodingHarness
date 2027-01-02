import type { EnvUseRequest } from "./env-ref.js";
import type { DomainEvent } from "./events.js";
import type { PlanQuestion } from "./plan-mode.js";

/** What a session's open question shows, whichever page asks it (plan20). */
export type EnquiryAsk =
  | { kind: "questions"; turnId: string; questions: PlanQuestion[]; /** Asked in plan mode, so the answer goes on planning. */ draft: boolean }
  | { kind: "plan"; turnId: string; plan: string }
  | {
      kind: "permission";
      prompt: { requestId: string; turnId: string; toolUseId: string | null; toolName: string; input: unknown; description: string | null };
    }
  | { kind: "choice"; choice: Omit<Extract<DomainEvent, { type: "agent.choice_requested" }>, "type" | "threadId"> }
  | { kind: "env"; request: EnvUseRequest }
  /** A run that needs its person: settled in the session itself. */
  | { kind: "run" };

export interface Enquiry {
  /** Unique among the open ones, and the same until it is answered. */
  id: string;
  ask: EnquiryAsk;
  /** One line for a list. */
  summary: string;
  askedAt: string;
  session: { id: string; hash: string; title: string; staff: boolean; orchestrator: boolean };
  project: { id: string; hash: string; name: string; workspaceHash: string | null; workspaceName: string | null; /** A quick session: the project is the session. */ quick: boolean; /** It can have an Orchestrator. */ orchestrated: boolean };
}
