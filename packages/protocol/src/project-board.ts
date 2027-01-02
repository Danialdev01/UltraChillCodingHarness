/** The Projects page (plan20): a project's stages, and what its card holds. */
export const PROJECT_STAGES = ["plan", "ongoing", "production", "maintenance", "archive"] as const;
export type ProjectStage = (typeof PROJECT_STAGES)[number];

export const PROJECT_STAGE_LABELS: Record<ProjectStage, string> = {
  plan: "Plan",
  ongoing: "Ongoing",
  production: "Production",
  maintenance: "Maintenance",
  archive: "Archive",
};

export const PROJECT_CARD_LIMITS = { type: 60, description: 300, goal: 200, linkLabel: 40, linkUrl: 2_000 } as const;

export function isProjectStage(value: unknown): value is ProjectStage {
  return typeof value === "string" && (PROJECT_STAGES as readonly string[]).includes(value);
}

/** A link a card may open: http or https, nothing that runs. */
export function isCardLink(value: string): boolean {
  if (value.length > PROJECT_CARD_LIMITS.linkUrl) return false;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

export interface ProjectCard {
  id: string;
  hash: string;
  name: string;
  stack: string;
  location: "cloud" | "sync" | "native";
  stage: ProjectStage;
  position: number;
  type: string | null;
  description: string;
  goal: string;
  link: { label: string; url: string } | null;
  tasks: { done: number; total: number };
  /** Sessions with a turn going. */
  running: number;
  /** Sessions that wait on a person. */
  waiting: number;
}
