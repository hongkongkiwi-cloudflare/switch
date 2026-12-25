import { describe, expect, it } from "vitest";
import { nextCronRun } from "../src/cron";

describe("cron timezone handling", () => {
  it("fires 9:00 in Hong Kong at 01:00Z (UTC+8)", () => {
    expect(nextCronRun("0 9 * * *", new Date("2026-12-25T16:30:00Z"), "Asia/Hong_Kong")).toBe(
      "2026-12-26T01:00:00.000Z",
    );
  });

  it("fires 9:00 in New York at 14:00Z in winter (EST) and 13:00Z in summer (EDT)", () => {
    expect(nextCronRun("0 9 * * *", new Date("2026-01-05T00:00:00Z"), "America/New_York")).toBe(
      "2026-01-05T14:00:00.000Z",
    );
    expect(nextCronRun("0 9 * * *", new Date("2026-06-05T00:00:00Z"), "America/New_York")).toBe(
      "2026-06-05T13:00:00.000Z",
    );
  });

  it("falls back to UTC for an unknown timezone", () => {
    expect(nextCronRun("0 9 * * *", new Date("2026-12-25T16:30:00Z"), "Not/AZone")).toBe(
      "2026-12-26T09:00:00.000Z",
    );
  });

  it("keeps UTC behavior when no timezone is given", () => {
    expect(nextCronRun("0 9 * * *", new Date("2026-12-25T16:30:00Z"))).toBe(
      "2026-12-26T09:00:00.000Z",
    );
  });
});
