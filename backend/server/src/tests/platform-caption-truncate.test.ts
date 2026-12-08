import { describe, expect, it } from "vitest";
import {
  postCharCount,
  truncateCaptionForPlatform,
  xWeightedLength,
} from "@social0/shared";

describe("truncateCaptionForPlatform", () => {
  it("leaves an X post that fits by weighted length untouched (long URL counts 23)", () => {
    const text = `${"a".repeat(190)} https://example.com/${"p".repeat(100)}`;
    expect(text.length).toBeGreaterThan(280);
    expect(xWeightedLength(text)).toBeLessThanOrEqual(280);
    expect(truncateCaptionForPlatform(text, "twitter_x")).toBe(text);
  });

  it("truncates X by weight, so CJK text stays within 280", () => {
    const out = truncateCaptionForPlatform("你".repeat(200), "twitter_x");
    expect(xWeightedLength(out)).toBeLessThanOrEqual(280);
    expect(out.endsWith("...")).toBe(true);
  });

  it("never cuts inside a URL", () => {
    const url = "https://example.com/" + "p".repeat(60);
    const out = truncateCaptionForPlatform(`${"word ".repeat(55)}${url} tail ${"x".repeat(50)}`, "twitter_x");
    expect(xWeightedLength(out)).toBeLessThanOrEqual(280);
    expect(out.includes("https://example.com/p")).toBe(out.includes(url));
  });

  it("counts Bluesky by graphemes, not UTF-16 units", () => {
    const fits = "👨‍👩‍👧".repeat(300);
    expect(fits.length).toBeGreaterThan(300);
    expect(truncateCaptionForPlatform(fits, "bluesky")).toBe(fits);
    const out = truncateCaptionForPlatform("a".repeat(400), "bluesky");
    expect(postCharCount(out, "bluesky")).toBeLessThanOrEqual(300);
  });
});
