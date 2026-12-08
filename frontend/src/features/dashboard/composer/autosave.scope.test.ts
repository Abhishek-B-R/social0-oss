import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerDraftScope, loadLocalDraft, saveLocalDraft } from "./autosave";
import type { ComposerDraft } from "./types";

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => (m.has(k) ? m.get(k)! : null),
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

const draft = (text: string) =>
  ({ parts: [{ text, media: [] }] }) as unknown as ComposerDraft;

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Every workspace of a team shares the `/dashboard/teams/:id` base path, so
 * an unsent post written for client A came back in client B's composer, one
 * click from going out on B's accounts.
 */
describe("composerDraftScope", () => {
  it("differs between two workspaces of the same team", () => {
    localStorage.setItem("social0.teamWorkspaceId:T", "W1");
    const a = composerDraftScope("/dashboard/teams/T");
    localStorage.setItem("social0.teamWorkspaceId:T", "W2");
    const b = composerDraftScope("/dashboard/teams/T");
    expect(a).not.toBe(b);
  });

  it("keeps client A's draft out of client B", () => {
    localStorage.setItem("social0.teamWorkspaceId:T", "W1");
    saveLocalDraft(composerDraftScope("/dashboard/teams/T"), draft("for client A"));
    localStorage.setItem("social0.teamWorkspaceId:T", "W2");
    expect(loadLocalDraft(composerDraftScope("/dashboard/teams/T"))).toBeNull();
  });

  it("differs between personal workspaces too", () => {
    localStorage.setItem("social0.personalWorkspaceId", "null");
    const main = composerDraftScope("/dashboard");
    localStorage.setItem("social0.personalWorkspaceId", "P2");
    expect(composerDraftScope("/dashboard")).not.toBe(main);
  });
});

/**
 * The in-memory copy (kept so attached files survive) was returned before
 * localStorage was read. A post written here, then sent from another tab
 * (which clears the stored slot), came back as unsent in this tab and could
 * be published a second time.
 */
describe("loadLocalDraft across tabs", () => {
  it("drops this tab's copy once another tab cleared the slot", () => {
    saveLocalDraft("tabs", draft("sent elsewhere"));
    localStorage.removeItem("social0-composer-autosave:tabs");
    expect(loadLocalDraft("tabs")).toBeNull();
  });

  it("prefers a newer save from another tab", () => {
    saveLocalDraft("tabs2", draft("old"));
    localStorage.setItem(
      "social0-composer-autosave:tabs2",
      JSON.stringify({ draft: draft("newer elsewhere"), savedAt: Date.now() + 1000 }),
    );
    expect(loadLocalDraft("tabs2")?.draft.parts[0]?.text).toBe("newer elsewhere");
  });

  it("still returns this tab's copy (with files) when it is the stored one", () => {
    saveLocalDraft("tabs3", draft("mine"));
    expect(loadLocalDraft("tabs3")?.draft.parts[0]?.text).toBe("mine");
  });
});

describe("loadLocalDraft when storage is full", () => {
  it("keeps this tab's copy when it could not be stored", () => {
    const failing = memoryStorage();
    failing.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    vi.stubGlobal("localStorage", failing);
    saveLocalDraft("full", draft("unsaved words"));
    expect(loadLocalDraft("full")?.draft.parts[0]?.text).toBe("unsaved words");
  });
});
