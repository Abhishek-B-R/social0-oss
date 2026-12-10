import { describe, expect, it } from "vitest";
import { parseInstagramAccountOptions } from "../lib/v1-platform-options.js";

describe("parseInstagramAccountOptions (/v1 platform_options.instagram)", () => {
  it("accepts story in snake_case and camelCase", () => {
    expect(parseInstagramAccountOptions({ story: true })).toEqual({ ok: true, options: { isStory: true } });
    expect(parseInstagramAccountOptions({ is_story: true })).toEqual({ ok: true, options: { isStory: true } });
    expect(parseInstagramAccountOptions({ isStory: false })).toEqual({ ok: true, options: { isStory: false } });
  });

  it("keeps the existing reel and comment options", () => {
    expect(
      parseInstagramAccountOptions({
        cover_image_url: "https://cdn.example/c.jpg",
        trial_reel: true,
        first_comment: " #tags ",
        collaborators: "@a, b",
      }),
    ).toEqual({
      ok: true,
      options: {
        coverImageUrl: "https://cdn.example/c.jpg",
        isTrialReel: true,
        firstComment: "#tags",
        collaborators: ["@a", "b"],
      },
    });
  });

  it("returns null when nothing is set and rejects more than 3 collaborators", () => {
    expect(parseInstagramAccountOptions({})).toEqual({ ok: true, options: null });
    expect(parseInstagramAccountOptions({ collaborators: ["a", "b", "c", "d"] }).ok).toBe(false);
  });
});
