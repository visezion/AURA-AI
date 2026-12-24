import { describe, expect, it } from "vitest";
import { AGENT_ROLES, KNOWN_JOB_KINDS, KNOWN_STAGES, ROLE_GROUPS } from "@/lib/agent-roles";
import { AGENTS, CYCLE_STAGES } from "@/db/schema";
import { INTEL_TASKS } from "@/server/intel/tasks";

describe("agent roles", () => {
  it("has 32 unique roles", () => {
    expect(AGENT_ROLES).toHaveLength(32);
    expect(new Set(AGENT_ROLES.map((r) => r.id)).size).toBe(32);
    expect(new Set(AGENT_ROLES.map((r) => r.name)).size).toBe(32);
  });
  it("references only existing agents, tasks, jobs and stages", () => {
    for (const r of AGENT_ROLES) {
      for (const a of r.agents) expect(AGENTS).toContain(a);
      for (const t of r.intelTasks) expect(INTEL_TASKS).toContain(t);
      for (const j of r.jobKinds) expect(KNOWN_JOB_KINDS).toContain(j);
      for (const s of r.stages) expect(KNOWN_STAGES).toContain(s);
      expect(ROLE_GROUPS).toContain(r.group);
    }
    for (const s of KNOWN_STAGES) expect(CYCLE_STAGES).toContain(s);
  });
  it("explains every partial or planned role", () => {
    for (const r of AGENT_ROLES) if (r.status !== "active") expect(r.note?.length ?? 0).toBeGreaterThan(10);
  });
  it("never marks a role active without code behind it", () => {
    for (const r of AGENT_ROLES.filter((x) => x.status === "active" && !x.note)) {
      expect(r.agents.length + r.intelTasks.length + r.jobKinds.length + r.stages.length).toBeGreaterThan(0);
    }
  });
});
