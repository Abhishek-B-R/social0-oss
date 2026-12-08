import { describe, expect, it } from "vitest";
import { emptyDraft } from "./payload";
import { validateComposer } from "./rules";
import type { ComposerAccount } from "./types";

const x: ComposerAccount = {
  id: "x",
  platform: "twitter_x",
  platformUsername: "x",
  profileImageUrl: null,
  isActive: true,
  isTwitterPremium: false,
  tokenExpired: false,
};

const countFor = (text: string) => {
  const draft = emptyDraft();
  draft.accountIds = ["x"];
  draft.parts[0]!.text = text;
  return validateComposer({ draft, accounts: [x], contentType: "text" }).networks[0]!;
};

describe("composer character count", () => {
  it("counts CJK as 2 on X and flags it over the limit", () => {
    const n = countFor("あ".repeat(150));
    expect(n.count).toBe(300);
    expect(n.state).toBe("over");
  });

  it("counts a long link as 23 on X", () => {
    expect(countFor("hi https://example.com/" + "a".repeat(100)).count).toBe(3 + 23);
  });
});
