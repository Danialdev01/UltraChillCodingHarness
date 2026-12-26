import type { SkillFinding, SkillUsageMode } from "@ucch/protocol/plain";
import type { SkillFile, SkillRecord, SkillStore } from "./skills.js";

/** A `SkillStore` held in memory, for tests. */
export function memorySkillStore() {
  const skills = new Map<string, SkillRecord>();
  const files = new Map<string, SkillFile[]>();
  const modes = new Map<string, SkillUsageMode>();
  const grants = new Map<string, string>();
  const uses: { userId: string; skillId: string; threadId: string | null }[] = [];
  let next = 0;
  const copy = <T>(value: T): T => structuredClone(value);
  const store: SkillStore = {
    list: async (userId) => [...skills.values()].filter((s) => s.userId === userId).sort((a, b) => a.name.localeCompare(b.name)).map(copy),
    byId: async (userId, id) => (skills.get(id)?.userId === userId ? copy(skills.get(id)!) : null),
    insert: async (userId, values, rows) => {
      const id = `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`;
      const record: SkillRecord = {
        id,
        userId,
        enabled: true,
        trigger: null,
        usageMode: null,
        auditStatus: "pending",
        findings: [] as SkillFinding[],
        contentHash: "",
        createdAt: new Date(),
        updatedAt: new Date(),
        ...copy(values),
      };
      skills.set(id, record);
      files.set(id, copy([...rows]));
      return copy(record);
    },
    update: async (id, patch, options = {}) => {
      const record = skills.get(id);
      if (!record) return false;
      if (options.expect && record.contentHash !== options.expect.contentHash) return false;
      if (options.expect?.unapproved && record.auditStatus === "approved") return false;
      Object.assign(record, copy(patch));
      if (options.files) files.set(id, copy([...options.files]));
      return true;
    },
    remove: async (userId, id) => skills.get(id)?.userId === userId && skills.delete(id),
    files: async (id) => copy(files.get(id) ?? []),
    userMode: async (userId) => modes.get(userId) ?? "auto",
    setUserMode: async (userId, mode) => void modes.set(userId, mode),
    grant: async (threadId, skillId, hash) => void grants.set(`${threadId}\0${skillId}`, hash),
    granted: async (threadIds, skillId, hash) => threadIds.some((t) => grants.get(`${t}\0${skillId}`) === hash),
    recordUse: async (userId, skillId, threadId) => void uses.push({ userId, skillId, threadId }),
    uses: async () => ({ totals: [], days: [] }),
  };
  return { store, skills, files, grants, uses };
}
