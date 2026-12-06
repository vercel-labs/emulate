import { describe, expect, it } from "vitest";
import { generateSlackId } from "../helpers.js";

describe("generateSlackId", () => {
  it("generates an 11 character ID for a single character prefix", () => {
    const id = generateSlackId("F");
    expect(id).toHaveLength(11);
    expect(id).toMatch(/^F[0-9A-F]{10}$/);
  });

  it("keeps the prefix and appends 10 uppercase hex characters", () => {
    const id = generateSlackId("C");
    expect(id.startsWith("C")).toBe(true);
    expect(id.slice(1)).toMatch(/^[0-9A-F]{10}$/);
  });

  it("generates unique IDs", () => {
    const ids = new Set(Array.from({ length: 100 }, () => generateSlackId("U")));
    expect(ids.size).toBe(100);
  });
});
