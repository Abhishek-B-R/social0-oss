import { describe, expect, it } from "vitest";
import { youtubeTags } from "../lib/publish-platforms/youtube.js";
import { instagramCollaborators } from "../lib/publish-platforms/instagram.js";

describe("youtubeTags", () => {
  it("strips #, dedupes and stays under YouTube's 500-character cap", () => {
    expect(youtubeTags(["#a", "a", " b ", 3, "<c>"])).toEqual(["a", "b", "c"]);
    const many = Array.from({ length: 100 }, (_, i) => `tag-number-${i}`);
    expect(youtubeTags(many).join(",").length).toBeLessThanOrEqual(500);
    expect(youtubeTags("nope")).toEqual([]);
  });
});

describe("instagramCollaborators", () => {
  it("keeps up to 3 valid usernames", () => {
    expect(instagramCollaborators(["@One", "two", "bad name!", "three", "four"])).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(instagramCollaborators([])).toBeUndefined();
  });
});
