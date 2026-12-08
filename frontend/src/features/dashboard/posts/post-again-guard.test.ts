import { describe, expect, it } from "vitest";
import { beginPostAgain, isPostAgainRunning } from "./post-again-guard";

describe("beginPostAgain", () => {
  it("refuses a second run for the same post while the first is in flight", () => {
    const release = beginPostAgain("p1");
    expect(release).not.toBeNull();
    expect(beginPostAgain("p1")).toBeNull();
    expect(isPostAgainRunning("p1")).toBe(true);
    release!();
    expect(isPostAgainRunning("p1")).toBe(false);
    const again = beginPostAgain("p1");
    expect(again).not.toBeNull();
    again!();
  });

  it("does not block a different post", () => {
    const a = beginPostAgain("a");
    const b = beginPostAgain("b");
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    a!();
    b!();
  });

  it("a late second release does not free a newer run", () => {
    const first = beginPostAgain("p2")!;
    first();
    const second = beginPostAgain("p2")!;
    first();
    expect(isPostAgainRunning("p2")).toBe(true);
    second();
  });
});
