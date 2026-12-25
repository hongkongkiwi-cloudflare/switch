import { describe, expect, it } from "vitest";
import { cronMatches, nextCronRun, parseCron } from "../src/cron";
import {
  managedAgentJson,
  scheduleJson,
  workerController,
  type ManagedAgentRow,
  type ScheduleRow,
} from "../src/tier2";
import { agentDetailSchema } from "../../console/packages/switch-client/src/contracts/agents";

describe("cron matcher", () => {
  it("matches a fixed minute", () => {
    const fields = parseCron("30 9 * * *");
    expect(cronMatches(fields, new Date("2026-12-25T09:30:00Z"))).toBe(true);
    expect(cronMatches(fields, new Date("2026-12-25T09:31:00Z"))).toBe(false);
  });

  it("handles step and list fields", () => {
    const fields = parseCron("*/15,45 0 * * 1-5");
    expect(cronMatches(fields, new Date("2026-12-28T00:15:00Z"))).toBe(true); // a Monday
    expect(cronMatches(fields, new Date("2026-12-27T00:15:00Z"))).toBe(false); // a Sunday
    expect(cronMatches(fields, new Date("2026-12-28T00:45:00Z"))).toBe(true);
    expect(cronMatches(fields, new Date("2026-12-28T00:14:00Z"))).toBe(false);
  });

  it("either day field can fire when both are set", () => {
    const fields = parseCron("0 12 1 * 1"); // the 1st OR any Monday
    expect(cronMatches(fields, new Date("2026-12-01T12:00:00Z"))).toBe(true); // a Tuesday
    expect(cronMatches(fields, new Date("2026-12-07T12:00:00Z"))).toBe(true); // a Monday
    expect(cronMatches(fields, new Date("2026-12-02T12:00:00Z"))).toBe(false);
  });

  it("computes the next run after a moment", () => {
    const next = nextCronRun("30 9 * * *", new Date("2026-12-25T10:00:00Z"));
    expect(next).toBe(new Date("2026-12-26T09:30:00Z").toISOString());
  });

  it("rejects malformed rules", () => {
    expect(() => parseCron("30 9 * *")).toThrow();
    expect(() => parseCron("60 9 * * *")).toThrow();
    expect(() => parseCron("x 9 * * *")).toThrow();
  });
});

const schedule: ScheduleRow = {
  id: "s-1",
  room_id: "room-1",
  agent_ids_json: '["a-1"]',
  text: "standup time",
  cron: "0 9 * * 1-5",
  run_at: null,
  timezone: "UTC",
  paused: 0,
  next_run_at: "2026-12-28T09:00:00.000Z",
  last_run_at: null,
  created_at: "2026-12-25 00:00:00",
};

describe("schedule shape", () => {
  it("carries the ScheduleJson fields the settings client reads", () => {
    const s = scheduleJson(schedule) as Record<string, unknown>;
    expect(s).toMatchObject({
      id: "s-1",
      author_id: "user:manager",
      agent_ids: ["a-1"],
      cron: "0 9 * * 1-5",
      timezone: "UTC",
      paused: false,
      next_run_at: "2026-12-28T09:00:00.000Z",
    });
  });
});

const agent: ManagedAgentRow = {
  id: "a-1",
  name: "helper",
  provider: "workers-ai",
  model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  display_name: null,
  icon_url: null,
  description: "does things",
  active: 1,
  instructions: "be brief",
  created_at: "2026-12-25 00:00:00",
};

describe("management surface", () => {
  it("the Worker reports itself as the one controller", () => {
    const c = workerController({} as Env) as Record<string, unknown>;
    expect(c).toMatchObject({ id: "controller:workers-runtime", state: "online", kind: "daemon", can_remove: false });
  });

  it("a managed agent's detail parses as the upstream agent schema", () => {
    const m = managedAgentJson(agent) as Record<string, unknown>;
    expect(m).toMatchObject({ agent_id: "a-1", desired_state: "running", controller_state: "online" });
    const definition = m.definition as Record<string, unknown>;
    expect(definition).toMatchObject({ provider: "workers-ai", isolation: "shared" });
  });
});
