import { describe, expect, it } from "vitest";
import {
  extractJson,
  parsePlan,
  PlanValidationError,
} from "../src/engine/planner";

const validPlan = {
  tasks: [
    { key: "db", title: "Schema", description: "contacts table", acceptance: "migration runs", role: "backend", deps: [] },
    { key: "api", title: "API", description: "CRUD", acceptance: "endpoints work", role: "backend", deps: ["db"] },
    { key: "ui", title: "UI", description: "list page", acceptance: "renders", role: "frontend", deps: ["api"] },
  ],
};

describe("extractJson", () => {
  it("pulls JSON out of a ```json fence", () => {
    const text = "Here is the plan:\n```json\n{\"tasks\":[]}\n```\nDone.";
    expect(extractJson(text)).toBe('{"tasks":[]}');
  });
  it("pulls a bare JSON object from prose", () => {
    expect(extractJson('blah { "a": { "b": 1 } } trailing')).toBe('{ "a": { "b": 1 } }');
  });
  it("returns null when there is no object", () => {
    expect(extractJson("no json here")).toBeNull();
  });
});

describe("parsePlan", () => {
  it("parses a valid fenced plan", () => {
    const plan = parsePlan("```json\n" + JSON.stringify(validPlan) + "\n```");
    expect(plan.tasks).toHaveLength(3);
    expect(plan.tasks[1].deps).toEqual(["db"]);
  });

  it("rejects an empty plan", () => {
    expect(() => parsePlan('{"tasks":[]}')).toThrow(PlanValidationError);
  });

  it("rejects duplicate keys", () => {
    const bad = { tasks: [validPlan.tasks[0], validPlan.tasks[0]] };
    expect(() => parsePlan(JSON.stringify(bad))).toThrow(/duplicate/);
  });

  it("rejects an invalid role", () => {
    const bad = { tasks: [{ ...validPlan.tasks[0], role: "wizard" }] };
    expect(() => parsePlan(JSON.stringify(bad))).toThrow(/invalid role/);
  });

  it("rejects a dep referencing an unknown key", () => {
    const bad = { tasks: [{ ...validPlan.tasks[0], deps: ["ghost"] }] };
    expect(() => parsePlan(JSON.stringify(bad))).toThrow(/unknown key/);
  });

  it("rejects a dependency cycle", () => {
    const bad = {
      tasks: [
        { key: "a", role: "backend", title: "", description: "", acceptance: "", deps: ["b"] },
        { key: "b", role: "backend", title: "", description: "", acceptance: "", deps: ["a"] },
      ],
    };
    expect(() => parsePlan(JSON.stringify(bad))).toThrow(/cycle/);
  });

  it("throws on non-JSON", () => {
    expect(() => parsePlan("total garbage")).toThrow(PlanValidationError);
  });
});

describe("parsePlan — complexity & priority", () => {
  it("keeps a valid complexity tier and priority", () => {
    const plan = parsePlan(
      JSON.stringify({
        tasks: [{ key: "a", title: "A", description: "", acceptance: "", role: "backend", deps: [], complexity: 5, priority: 3 }],
      }),
    );
    expect(plan.tasks[0].complexity).toBe(5);
    expect(plan.tasks[0].priority).toBe(3);
  });

  it("defaults a missing/invalid complexity to the moderate tier, priority to task order", () => {
    const plan = parsePlan(
      JSON.stringify({
        tasks: [
          { key: "a", title: "A", description: "", acceptance: "", role: "backend", deps: [] },
          { key: "b", title: "B", description: "", acceptance: "", role: "backend", deps: [], complexity: 99 },
        ],
      }),
    );
    expect(plan.tasks[0].complexity).toBe(3); // default tier
    expect(plan.tasks[0].priority).toBe(0); // index fallback
    expect(plan.tasks[1].complexity).toBe(3); // 99 is out of range → default
    expect(plan.tasks[1].priority).toBe(1);
  });
});
