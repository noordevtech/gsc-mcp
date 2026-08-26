import { describe, expect, it } from "vitest";
import {
  clamp,
  daysAgoIso,
  formatDate,
  formatDateTime,
  round,
  siteNotFoundError,
  splitLines,
  toInt,
  todayIso,
} from "../src/helpers";

describe("helpers", () => {
  it("rounds to the same precision the Python server used", () => {
    expect(round(0.123456, 4)).toBe(0.1235);
    expect(round(12.345, 1)).toBe(12.3);
    expect(round(0, 4)).toBe(0);
  });

  it("formats API timestamps in UTC", () => {
    expect(formatDateTime("2024-03-05T14:07:09.000Z")).toBe("2024-03-05 14:07");
    expect(formatDate("2024-03-05T14:07:09.000Z")).toBe("2024-03-05");
  });

  it("passes through unparseable timestamps instead of erroring", () => {
    expect(formatDateTime("not-a-date")).toBe("not-a-date");
    expect(formatDateTime(undefined)).toBeNull();
  });

  it("derives date ranges in UTC", () => {
    expect(todayIso()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const days = 28;
    const start = new Date(daysAgoIso(days));
    const end = new Date(todayIso());
    expect((end.getTime() - start.getTime()) / 86_400_000).toBe(days);
  });

  it("coerces GSC's string counters", () => {
    expect(toInt("12")).toBe(12);
    expect(toInt(3)).toBe(3);
    expect(toInt(undefined)).toBe(0);
    expect(toInt("")).toBe(0);
  });

  it("clamps and splits like the Python code", () => {
    expect(clamp(0, 1, 500)).toBe(1);
    expect(clamp(9999, 1, 500)).toBe(500);
    expect(splitLines(" a \n\n b \n")).toEqual(["a", "b"]);
  });

  it("tailors the 404 guidance to the property type", () => {
    expect(siteNotFoundError("sc-domain:example.com")).toContain("Domain properties require");
    expect(siteNotFoundError("https://example.com/")).toContain("sc-domain:example.com");
  });
});
