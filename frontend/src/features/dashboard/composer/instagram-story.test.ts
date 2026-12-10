import { describe, expect, it } from "vitest";
import { buildMetadata, draftFromPost, emptyDraft } from "./payload";
import { validateComposer } from "./rules";
import type { ComposerAccount, ComposerMedia } from "./types";

const acc = (id: string, platform: string): ComposerAccount => ({
  id,
  platform,
  platformUsername: id,
  profileImageUrl: null,
  isActive: true,
  isTwitterPremium: false,
  tokenExpired: false,
});
const ig = acc("ig", "instagram");
const fb = acc("fb", "facebook");
const img = (id: string): ComposerMedia => ({
  id,
  kind: "image",
  existingId: id,
  previewUrl: `https://cdn.example/${id}.jpg`,
  width: 1080,
  height: 1920,
});

function storyDraft(media: ComposerMedia[], text = "") {
  const draft = emptyDraft();
  draft.accountIds = ["ig"];
  draft.parts[0]!.text = text;
  draft.parts[0]!.media = media;
  draft.instagram = { isTrialReel: false, isStory: true, firstComment: "#tags", collaborators: ["a"] };
  return draft;
}

describe("Instagram story in the composer", () => {
  it("saves isStory per Instagram account and drops feed-only options", () => {
    const metadata = buildMetadata({
      draft: storyDraft([img("m1")]),
      type: "image",
      accounts: [ig],
      partMediaIds: [["m1"]],
      action: "schedule",
    });
    expect(metadata.instagram).toEqual({ ig: { isTrialReel: false, isStory: true } });
  });

  it("restores the story flag when editing", () => {
    const metadata = { instagram: { ig: { isTrialReel: false, isStory: true } } };
    const back = draftFromPost(
      { id: "p", originalContent: "", scheduledAt: null, connectedAccountIds: ["ig"], media: [], metadata },
      [ig],
      { keepSchedule: false },
    );
    expect(back.instagram.isStory).toBe(true);
  });

  it("blocks a story with more than one item", () => {
    const res = validateComposer({ draft: storyDraft([img("m1"), img("m2")]), accounts: [ig], contentType: "image" });
    expect(res.issues.some((i) => i.id === "instagram-story-one-item")).toBe(true);
  });

  it("still asks for a caption (the post keeps it) and notes that the story won't show it", () => {
    const draft = storyDraft([img("m1")]);
    draft.accountIds = ["ig", "fb"];
    const empty = validateComposer({ draft, accounts: [ig, fb], contentType: "image" });
    expect(empty.issues.some((i) => i.id === "no-text")).toBe(true);
    draft.parts[0]!.text = "hello";
    const res = validateComposer({ draft, accounts: [ig, fb], contentType: "image" });
    expect(res.warnings.some((w) => w.id === "instagram-story-caption")).toBe(true);
  });
});
