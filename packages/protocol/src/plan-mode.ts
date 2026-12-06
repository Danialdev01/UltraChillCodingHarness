/**
 * Plan mode (`/plan` in the composer), as Claude Code's and Codex's CLIs
 * have it.
 *
 * A message sent in plan mode is a `draft` turn: the agent reads and
 * searches but changes nothing, asks the person whatever it needs to
 * confirm, and -- once it has what it needs -- writes the plan between the
 * `<proposed_plan>` tags. The chat offers to run a plan it finds there; the
 * person's yes is a `run` turn, which carries the plan out to the end.
 */
export const PLAN_OPEN = "<proposed_plan>";
export const PLAN_CLOSE = "</proposed_plan>";
/** A draft's questions, as JSON (`PlanQuestion[]`), for the chat to offer as a form. */
export const QUESTIONS_OPEN = "<plan_questions>";
export const QUESTIONS_CLOSE = "</plan_questions>";

/**
 * Which round of planning a draft is: the `first` message of a plan, or a
 * `followup` -- the person's answers to the questions, or changes asked of
 * a plan already proposed ("Keep planning").
 */
export type PlanRound = "first" | "followup";

/** What every draft turn is told ahead of the person's message, whatever its round. */
export const PLAN_DRAFT_RULES = `<plan-mode>
You are in plan mode. Plan only: do not edit, create or delete files, do not commit, install or run anything that changes the workspace or the outside world. Read, search and run read-only commands as much as the plan needs.

These rules replace any other plan-mode instructions you may have, a harness's own included: there is no plan file to write and no plan-approval or question tool to call. Your questions and your plan both go in your reply, as text; the chat shows them to the person and offers to run the plan.

How to plan:
1. Work out what the person is asking for, then explore the code it touches: read the files, follow the calls, find the tests and the conventions. Resolve every fact you can discover with your tools before asking anything; never ask what the code already answers.
2. Questions: ask about what only the person can decide -- the goal and what "done" looks like, scope (what is in, what is out), behaviour and edge cases, a choice between approaches, constraints (compatibility, performance, look and feel). Keep each short, give the options you see and mark the one you recommend, so "go with your recommendations" is a complete answer. Above them, say in a few lines what you found in the code, so the person answers knowing how things work now. Write the questions once, as a JSON array between ${QUESTIONS_OPEN} and ${QUESTIONS_CLOSE} (not also as a list in prose): the chat turns them into a form the person answers. Each question is {"question": "...", "type": "select" | "multi" | "text", "options": ["...", "..."], "recommended": "..."}: "select" picks one option, "multi" picks any number (its "recommended" may be an array), "text" is a free answer (no options; an optional "placeholder"). Options are short labels; put a one-line explanation in an option as {"label": "...", "description": "..."}. The person can always type their own answer instead of an option. A turn that asks questions ends there, without a plan.
3. The plan: once nothing is left that would change it, write it between ${PLAN_OPEN} and ${PLAN_CLOSE}, in Markdown: the goal in one line; the decisions made (the person's answers, and your choices where they left it to you); numbered steps, each naming the files it changes and what changes in them; how the result will be verified (tests, commands, what to look at); and the risks. Make it decision-complete: every choice made, so it can be carried out without further questions. Then end your turn without starting on it: the person approves the plan in the chat, and it is carried out after that.
</plan-mode>`;

/** The first round of a plan: explore, then ask before planning. */
export const PLAN_FIRST_ROUND = `<plan-round>
This is the start of the plan. Explore first, then end this turn with your questions (step 2) and no plan yet: a request almost always leaves something only the person can decide, and a plan built on guesses is the thing plan mode is for avoiding. Write the plan straight away only when the request already settles every decision that would change it -- and then say in one line why there was nothing to ask.
</plan-round>`;

/** A later round: the person answered, or asked for changes to the plan. */
export const PLAN_FOLLOWUP_ROUND = `<plan-round>
The person is answering your questions or asking for changes to the plan. Fold what they said into the plan; "you decide", "defaults" or silence on a question means your recommendation. If an answer opens a new decision that would change the plan, ask about it (step 2) instead of guessing. Otherwise write the full plan again (step 3), not only what changed.
</plan-round>`;

/** Ahead of a draft turn's message. */
export function planDraftPrompt(text: string, round: PlanRound = "first"): string {
  return `${PLAN_DRAFT_RULES}\n${round === "first" ? PLAN_FIRST_ROUND : PLAN_FOLLOWUP_ROUND}\n\n${text}`;
}

/**
 * The round of the draft just sent, from the thread's messages in order
 * (the one just sent last): a follow-up when the message before it was a
 * draft too, so the conversation is already planning.
 */
export function planRoundOf(messages: readonly { plan?: string | undefined }[]): PlanRound {
  const previous = messages[messages.length - 2];
  return previous?.plan === "draft" ? "followup" : "first";
}

/**
 * What a run turn is told: the approved plan, to carry out to the end. The
 * plan rides in the prompt rather than relying on the history, so it holds
 * after the session has compacted.
 */
export function planRunPrompt(plan: string, text: string): string {
  return `<approved-plan>
${plan.trim()}
</approved-plan>

The person approved the plan above. Carry it out now, every step, in order, to the end, without stopping to ask unless you are blocked on something only they can decide. Plan mode is over: edit files and run commands as the steps need. Verify the result as the plan says, and finish with a short account of what was done and what the checks showed.

${text}`;
}

/**
 * The newest finished plan in an agent's text, without its tags, or null.
 * An open tag with no close yet is a plan still being written: not one.
 */
export function proposedPlanIn(text: string): string | null {
  const close = text.lastIndexOf(PLAN_CLOSE);
  if (close === -1) return null;
  const open = text.lastIndexOf(PLAN_OPEN, close);
  if (open === -1) return null;
  const plan = text.slice(open + PLAN_OPEN.length, close).trim();
  return plan || null;
}

/** The text as the chat shows it: the plan's tags gone, its Markdown kept. */
export function stripPlanTags(text: string): string {
  return text.split(PLAN_OPEN).join("").split(PLAN_CLOSE).join("");
}

/** One of a draft's questions (`<plan_questions>`), as the chat's form asks it. */
export interface PlanQuestion {
  question: string;
  /** `select`: one option; `multi`: any number; `text`: a free answer. */
  type: "select" | "multi" | "text";
  options: { label: string; description?: string }[];
  /** The labels the agent recommends: at most one for `select`. */
  recommended: string[];
  placeholder?: string;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** One question from the agent's JSON, leniently, or null when it has none. */
function parseQuestion(raw: unknown): PlanQuestion | null {
  if (typeof raw === "string") return str(raw) ? { question: raw.trim(), type: "text", options: [], recommended: [] } : null;
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const question = str(record.question) ?? str(record.text) ?? str(record.title);
  if (!question) return null;
  const options = (Array.isArray(record.options) ? record.options : [])
    .map((option): { label: string; description?: string } | null => {
      if (typeof option === "string") return str(option) ? { label: option.trim() } : null;
      if (!option || typeof option !== "object") return null;
      const o = option as Record<string, unknown>;
      const label = str(o.label) ?? str(o.value) ?? str(o.title);
      if (!label) return null;
      const description = str(o.description);
      return description ? { label, description } : { label };
    })
    .filter((option): option is { label: string; description?: string } => option !== null);
  const kind = String(record.type ?? "").toLowerCase();
  const type: PlanQuestion["type"] = options.length === 0
    ? "text"
    : kind === "multi" || kind === "multiselect" || kind === "multi_select" || kind === "checkbox" || record.multiSelect === true
      ? "multi"
      : "select";
  const labels = new Set(options.map((option) => option.label));
  const recommended = (Array.isArray(record.recommended) ? record.recommended : [record.recommended])
    .map(str)
    .filter((label): label is string => label !== null && labels.has(label));
  const placeholder = str(record.placeholder);
  return {
    question,
    type,
    options: type === "text" ? [] : options,
    recommended: type === "select" ? recommended.slice(0, 1) : type === "multi" ? recommended : [],
    ...(placeholder ? { placeholder } : {}),
  };
}

/**
 * The newest finished questions block in an agent's text, or null: none,
 * one still being written, or JSON that holds no question.
 */
export function planQuestionsIn(text: string): PlanQuestion[] | null {
  const close = text.lastIndexOf(QUESTIONS_CLOSE);
  if (close === -1) return null;
  const open = text.lastIndexOf(QUESTIONS_OPEN, close);
  if (open === -1) return null;
  let body = text.slice(open + QUESTIONS_OPEN.length, close).trim();
  // A model may fence it as code.
  body = body.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { questions?: unknown }).questions)
      ? (parsed as { questions: unknown[] }).questions
      : [];
  const questions = list.map(parseQuestion).filter((q): q is PlanQuestion => q !== null);
  return questions.length ? questions : null;
}

/** The questions as Markdown, for the transcript. */
export function planQuestionsMarkdown(questions: readonly PlanQuestion[]): string {
  return questions
    .map((q, i) => {
      const kind = q.type === "multi" ? " _(pick any)_" : "";
      const options = q.options.map((option) => {
        const mark = q.recommended.includes(option.label) ? " _(recommended)_" : "";
        return `   - ${option.label}${mark}${option.description ? ` -- ${option.description}` : ""}`;
      });
      return [`${i + 1}. **${q.question}**${kind}`, ...options].join("\n");
    })
    .join("\n");
}

/**
 * The text as the chat shows it: each finished questions block drawn as a
 * Markdown list (left as it was when its JSON does not parse), and one still
 * being written hidden until it closes.
 */
export function renderPlanQuestions(text: string): string {
  let out = "";
  let rest = text;
  for (;;) {
    const open = rest.indexOf(QUESTIONS_OPEN);
    if (open === -1) return out + rest;
    out += rest.slice(0, open);
    const close = rest.indexOf(QUESTIONS_CLOSE, open);
    if (close === -1) return out;
    const block = rest.slice(open, close + QUESTIONS_CLOSE.length);
    const questions = planQuestionsIn(block);
    out += questions ? `\n\n${planQuestionsMarkdown(questions)}\n\n` : block.slice(QUESTIONS_OPEN.length, -QUESTIONS_CLOSE.length);
    rest = rest.slice(close + QUESTIONS_CLOSE.length);
  }
}

/** The person's answer to one question: the options picked, and what they typed. */
export interface PlanAnswer {
  picked: string[];
  text: string;
}

/** The reply the form sends: each question with its answer, or "your recommendation". */
export function planAnswersText(questions: readonly PlanQuestion[], answers: readonly (PlanAnswer | undefined)[]): string {
  return questions
    .map((q, i) => {
      const answer = answers[i];
      const parts = [...(answer?.picked ?? [])];
      const typed = answer?.text.trim();
      if (typed) parts.push(typed);
      return `${i + 1}. ${q.question}\n   ${parts.length ? parts.join("; ") : "Your recommendation."}`;
    })
    .join("\n");
}
