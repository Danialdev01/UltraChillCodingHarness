import type { ReasoningEffort } from "./commands.js";

const order: readonly ReasoningEffort[] = ["off", "low", "medium", "high", "xhigh", "max"];

export function effortByIntent(input: {
  explicit?: ReasoningEffort | null | boolean;
  mode?: string | null;
  planDraft?: boolean;
  text: string;
  supported: readonly ReasoningEffort[];
  modelDefault?: ReasoningEffort | null;
}): { effort: ReasoningEffort; reason: "plan" | "research" | "small-edit" } | null {
  const { explicit, mode, planDraft, text, supported, modelDefault } = input;
  if (explicit || !modelDefault) return null;
  const reason = planDraft || mode === "plan" ? "plan" : mode === "research" ? "research" : "small-edit";
  if (reason === "small-edit") {
    const edit = text.trim();
    const simple = /^(?:please )?(?:fix (?:a |the )?typo(?: .+)?|rename [\w-]+ to [\w-]+\.?|(?:rename|change|replace|update) (?:the )?(?:label|title|heading|text|color|colour|button text|copy) .+)$/i;
    const complex = /[\n\r?!;]|\.\s|\b(?:why|how|debug\w*|investigat\w*|refactor\w*|analy[sz]\w*|diagnos\w*|error|bug|and|then|also|across|all)\b/i;
    if ((mode && mode !== "default") || edit.length > 120 || !simple.test(edit) || complex.test(edit)) return null;
  }
  const effort = reason === "small-edit" ? "low" : "medium";
  return supported.includes(effort) && order.indexOf(effort) < order.indexOf(modelDefault)
    ? { effort, reason } : null;
}
