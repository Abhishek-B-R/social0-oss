import { describe, expect, it } from "vitest";
import { validateContentLength } from "../lib/publish-validation.js";

describe("validateContentLength", () => {
  // The TikTok photo publisher sends up to 4000 chars; a 2200 cap here made that path unreachable.
  it("lets a TikTok photo description up to 4000 characters through", () => {
    expect(validateContentLength("tiktok", "a".repeat(3000))).toBeNull();
    expect(validateContentLength("tiktok", "a".repeat(4001))).toMatch(/4000/);
  });
});
