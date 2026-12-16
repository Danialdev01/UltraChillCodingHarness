import { expect, it } from "vitest";
import { ProjectCommand } from "./project-commands.js";

const lint = { id: "lint", label: "Lint", command: "pnpm lint" };

it("takes a check's scope and time limit, and leaves plain buttons as they were", () => {
  expect(ProjectCommand.parse(lint)).toEqual(lint);
  const check = { ...lint, check: true, scope: "lint", timeoutSeconds: 60 };
  expect(ProjectCommand.parse(check)).toEqual(check);
});

it("refuses an unknown scope and a time limit out of range", () => {
  for (const bad of [{ scope: "build" }, { timeoutSeconds: 0 }, { timeoutSeconds: 1801 }, { check: "yes" }]) {
    expect(ProjectCommand.safeParse({ ...lint, ...bad }).success).toBe(false);
  }
});
