import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { ALL, buildSchemas, hostToolSchemas, hostToolsFor, schemasFor, selectPreset, toolByName, toolsFor } from "./registry.js";
import { defineTool, type AnyTool } from "./tool.js";
import { toJsonSchema } from "./schema.js";

const tool = (name: string, permission: "read" | "write" | "exec", schema = z.strictObject({})) =>
  defineTool({
    name,
    description: `the ${name} tool`,
    inputSchema: schema,
    permission,
    async run() {
      return { content: name };
    },
  }) as AnyTool;

// Deliberately not in alphabetical order: the point of the array is that its
// order is arbitrary but fixed, and nothing downstream may re-derive it.
const FIXTURE: readonly AnyTool[] = Object.freeze([
  tool("read_file", "read", z.strictObject({ path: z.string(), offset: z.number().nullable() })),
  tool("write_file", "write"),
  tool("list_dir", "read"),
  tool("bash", "exec"),
  tool("grep", "read"),
  tool("current_time", "read"),
]);

describe("toJsonSchema", () => {
  it("emits a strict object schema without the $schema key", () => {
    const json = toJsonSchema(
      "read_file",
      z.strictObject({ path: z.string().describe("workspace path") }),
    );

    expect(json).toEqual({
      type: "object",
      properties: { path: { type: "string", description: "workspace path" } },
      required: ["path"],
      additionalProperties: false,
    });
    // Providers ignore it and it is pure noise in the cached prefix.
    expect(json).not.toHaveProperty("$schema");
  });

  it("keeps a nullable input required, which is how optionality is expressed", () => {
    const json = toJsonSchema("read_file", z.strictObject({ limit: z.number().nullable() }));
    expect(json.required).toEqual(["limit"]);
  });

  // The failure this exists to prevent is a provider 400 in the middle of
  // somebody's turn, with nothing pointing at the tool that caused it.
  it("refuses .optional(), naming the offending properties", () => {
    expect(() =>
      toJsonSchema("grep", z.strictObject({ pattern: z.string(), glob: z.string().optional() })),
    ).toThrow(/grep: glob used \.optional\(\)/);
  });

  it("refuses a schema that would let the model send anything", () => {
    // z.object and z.strictObject both emit additionalProperties: false under
    // zod's input view, so this is the case that actually differs.
    expect(() => toJsonSchema("grep", z.looseObject({ pattern: z.string() }))).toThrow(
      /must forbid extra properties/,
    );
    expect(() => toJsonSchema("grep", z.string())).toThrow(/must be an object/);
  });
});

describe("presets", () => {
  it("filters without reordering", () => {
    expect(selectPreset(FIXTURE, "standard").map((t) => t.name)).toEqual(
      FIXTURE.map((t) => t.name),
    );
    expect(selectPreset(FIXTURE, "readonly").map((t) => t.name)).toEqual([
      "read_file",
      "list_dir",
      "grep",
      "current_time",
    ]);
    expect(selectPreset(FIXTURE, "minimal").map((t) => t.name)).toEqual([
      "read_file",
      "list_dir",
      "grep",
      "current_time",
    ]);
  });

  it("excludes writing and executing tools from readonly", () => {
    const names = selectPreset(FIXTURE, "readonly").map((t) => t.name);
    expect(names).not.toContain("write_file");
    expect(names).not.toContain("bash");
  });

  it("hands back a frozen array, so a caller cannot reorder it in place", () => {
    const tools = selectPreset(FIXTURE, "standard");
    expect(Object.isFrozen(tools)).toBe(true);
    expect(() => (tools as AnyTool[]).reverse()).toThrow();
  });
});

describe("buildSchemas", () => {
  it("produces one strict schema per tool, in the array's order", () => {
    const schemas = buildSchemas(FIXTURE);
    expect([...schemas.keys()]).toEqual(FIXTURE.map((t) => t.name));
    expect(schemas.get("read_file")).toEqual({
      type: "function",
      function: {
        name: "read_file",
        description: "the read_file tool",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            offset: {
              anyOf: [{ type: "number" }, { type: "null" }],
            },
          },
          required: ["path", "offset"],
          additionalProperties: false,
        },
        strict: true,
      },
    });
  });

  // Two tools under one name makes the model's call ambiguous and silently
  // breaks the preset filters.
  it("refuses duplicate names", () => {
    expect(() => buildSchemas([tool("grep", "read"), tool("grep", "exec")])).toThrow(
      /duplicate tool name: grep/,
    );
  });

  // This is what makes a bad tool a boot failure rather than a turn failure.
  it("propagates a schema violation, which is what stops the server at boot", () => {
    expect(() =>
      buildSchemas([tool("grep", "read", z.strictObject({ x: z.string().optional() }))]),
    ).toThrow(/used \.optional\(\)/);
  });
});

describe("the prompt-cache canary", () => {
  it("serialises identically across calls", () => {
    // The tool block is the first thing in the cached prefix, so one changed
    // byte between two requests costs the whole turn's cache -- and nothing
    // about the reply looks wrong when it happens.
    const first = schemasFor("standard");
    const second = schemasFor("standard");

    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    // Same object, not merely an equal one: the cache is what guarantees the
    // bytes cannot drift even if schema generation ever became non-pure.
    expect(second).toBe(first);
  });

  it("caches each preset separately and freezes what it returns", () => {
    expect(schemasFor("readonly")).toBe(schemasFor("readonly"));
    expect(toolsFor("minimal")).toBe(toolsFor("minimal"));
    expect(Object.isFrozen(schemasFor("standard"))).toBe(true);
  });

  it("draws every preset from the one frozen ALL array", () => {
    // Empty until the tools land in Stage 4; the invariant is that presets
    // never contain anything ALL does not.
    expect(Object.isFrozen(ALL)).toBe(true);
    for (const preset of ["standard", "readonly", "minimal"] as const) {
      for (const t of toolsFor(preset)) expect(ALL).toContain(t);
    }
  });
});

describe("hostToolsFor", () => {
  const names = (preset: Parameters<typeof hostToolsFor>[0]) => hostToolsFor(preset).map((tool) => tool.name);

  it("offers OMP only what it has nothing of its own for", () => {
    expect(names("standard")).toEqual(["current_time", "attach_upload", "show_widget"]);
    expect(names("research")).toEqual(["current_time", "research_search", "research_read", "research_browse", "show_widget"]);
    expect(names("documentation")).toEqual([
      "current_time",
      "attach_upload",
      "doc_skill",
      "doc_read",
      "doc_inspect",
      "doc_edit",
      "doc_render",
      "doc_diagram",
      "doc_chart",
      "doc_check",
      "show_widget",
    ]);
    expect(hostToolsFor("standard", { widgets: false }).map((tool) => tool.name)).toEqual(["current_time", "attach_upload"]);
  });

  it("never offers a file, search or shell tool, which OMP has", () => {
    for (const preset of ["standard", "research", "documentation"] as const) {
      for (const name of ["read_file", "write_file", "edit_file", "delete_file", "list_dir", "glob", "grep", "bash", "web_search", "web_fetch"]) {
        expect(names(preset)).not.toContain(name);
      }
    }
  });

  it("offers only members of the preset, so runTool finds every one", () => {
    for (const preset of ["standard", "research", "documentation"] as const) {
      for (const name of names(preset)) expect(toolByName(preset, name)).toBeDefined();
    }
  });

  it("describes each with the schema a native turn sends", () => {
    const [time] = hostToolSchemas("standard");
    const native = schemasFor("standard").find((schema) => schema.function.name === "current_time")!;
    expect(time).toEqual({
      name: "current_time",
      label: "current_time",
      description: native.function.description,
      parameters: native.function.parameters,
    });
  });
});

describe("web gate", () => {
  it("withholds every web tool when the web is off, and only those", () => {
    const on = toolsFor("standard").map((t) => t.name);
    const off = toolsFor("standard", { web: false }).map((t) => t.name);
    expect(on).toContain("web_search");
    expect(off).not.toContain("web_search");
    expect(off).not.toContain("web_fetch");
    expect(on.filter((n) => n !== "web_search" && n !== "web_fetch")).toEqual(off);
    expect(toolsFor("research", { web: false }).map((t) => t.name)).not.toContain("research_search");
  });
});

describe("use_skill", () => {
  const skills = async (name: string) => (name === "commit" ? "Write it well." : null);

  it("is offered only where the server binds the owner's skills, on every preset but minimal", () => {
    for (const preset of ["readonly", "standard", "research", "documentation"] as const) {
      expect(toolsFor(preset).map((t) => t.name)).not.toContain("use_skill");
      expect(toolsFor(preset, { skills }).map((t) => t.name)).toContain("use_skill");
    }
    expect(toolsFor("minimal", { skills }).map((t) => t.name)).not.toContain("use_skill");
  });

  it("sits after every tool before it, so adding it moved no other tool", () => {
    // Only the output tools (plan12), a run's tools (plan15 L2, L5c) the evaluator's (L5b), the environment variable tools and the Orchestrator's (plan20) have been appended since.
    expect(ALL.at(-22)?.name).toBe("use_skill");
  });

  it("answers with the skill, and refuses one that is not enabled", async () => {
    const useSkill = toolByName("standard", "use_skill", { skills })!;
    const ctx = { skills } as unknown as Parameters<typeof useSkill.run>[1];
    expect(await useSkill.run({ name: "commit" }, ctx)).toMatchObject({ content: "Write it well." });
    expect(await useSkill.run({ name: "gone" }, ctx)).toMatchObject({ isError: true });
  });
});


describe("output_search and output_read", () => {
  const outputs = {
    store: async () => ({ id: "out_aaaaaaaaaa", bytes: 0, lines: 0 }),
    call: async () => ({ content: "" }),
  };
  const OUTPUT = ["output_search", "output_read"];

  it("are withheld without a store, so headless runs and tests are unchanged", () => {
    for (const preset of ["readonly", "minimal", "standard", "ptc", "research", "documentation"] as const) {
      const names = toolsFor(preset).map((t) => t.name);
      for (const name of OUTPUT) expect(names).not.toContain(name);
    }
  });

  it("are offered on every preset, minimal included, where the server binds the store", () => {
    // The way back to what the loop hid: any preset can produce a large result.
    for (const preset of ["readonly", "minimal", "standard", "ptc", "research", "documentation"] as const) {
      const names = toolsFor(preset, { outputs }).map((t) => t.name);
      expect(names.slice(-2)).toEqual(OUTPUT);
    }
  });

  it("change no other tool's schema or position", () => {
    const without = schemasFor("standard");
    const withOutputs = schemasFor("standard", { outputs });
    expect(withOutputs.slice(0, without.length)).toEqual(without);
    expect(withOutputs.length).toBe(without.length + 2);
  });

  it("are not OMP host tools: the bridge has its own", () => {
    expect(hostToolsFor("standard", { outputs }).map((t) => t.name)).not.toContain("output_search");
  });
});

describe("the environment variable tools", () => {
  const env = async () => ({ content: "ok" });
  const names = (preset: Parameters<typeof toolsFor>[0], options = {}) => toolsFor(preset, options).map((t) => t.name).filter((n) => n.startsWith("env_"));

  it("are offered where the server binds them, on presets that may change something", () => {
    expect(names("standard")).toEqual([]);
    expect(names("standard", { env })).toEqual(["env_list", "env_request", "env_run"]);
    for (const preset of ["readonly", "minimal", "research"] as const) expect(names(preset, { env })).toEqual([]);
  });
});

describe("an Orchestrator's tools", () => {
  const names = (role: "orchestrator" | "staff" | null, preset: "readonly" | "standard" = "standard") =>
    toolsFor(preset, { coordination: async () => ({ content: "" }), role }).map((tool) => tool.name);

  it("lets it start and watch sessions, and change no file", () => {
    const offered = names("orchestrator", "readonly");
    expect(offered).toEqual(expect.arrayContaining(["orchestrator_start", "orchestrator_sessions", "orchestrator_overlaps", "orchestrator_stop", "ucch_message", "read_file"]));
    for (const name of ["write_file", "edit_file", "delete_file", "bash", "staff_report"]) expect(offered).not.toContain(name);
  });

  it("gives staff only its report, and any other session neither", () => {
    expect(names("staff")).toContain("staff_report");
    expect(names("staff").filter((name) => name.startsWith("orchestrator_"))).toEqual([]);
    expect(names(null).filter((name) => name.startsWith("orchestrator_") || name === "staff_report")).toEqual([]);
  });
});
