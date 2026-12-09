import type { ComposerDraft, ComposerMedia } from "./types";
import {
  getTeamIdFromPathname,
  readPersonalWorkspaceId,
  readTeamWorkspaceId,
} from "@/lib/dashboard-base-path";

/**
 * Autosave for posts that don't exist on the server yet.
 *
 * - In memory (this tab): the whole draft, files included, so closing and
 *   reopening the composer, or expanding the modal to the full page, loses
 *   nothing.
 * - localStorage: text, accounts and settings (files can't be stored), so a
 *   reload or a closed tab still brings the words back.
 *
 * Keyed by workspace (`composerDraftScope`) so a post never shows up in
 * another workspace's composer.
 */

type Saved = { draft: ComposerDraft; savedAt: number; workspaceId?: string };

/**
 * Autosave slot for the composer at `basePath`. Every workspace of a team
 * shares the `/dashboard/teams/:id` base path (and every personal one
 * `/dashboard`), so the workspace id is part of the key: otherwise a post
 * written for one client came back in another client's composer. The id is
 * written before a workspace switch reloads, so it is current here.
 */
function currentWorkspaceId(basePath: string): string | null {
  const teamId = getTeamIdFromPathname(basePath);
  return teamId ? readTeamWorkspaceId(teamId) : readPersonalWorkspaceId();
}

export function composerDraftScope(basePath: string): string {
  const workspaceId = currentWorkspaceId(basePath);
  return workspaceId ? `composer:${basePath}:${workspaceId}` : `composer:${basePath}`;
}

const memory = new Map<string, Saved>();
/** Scopes whose latest save could not be stored (quota, private mode). */
const memoryOnly = new Set<string>();
const PREFIX = "social0-composer-autosave:";
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function storageKey(scope: string): string {
  return `${PREFIX}${scope}`;
}

function stripFiles(draft: ComposerDraft): ComposerDraft {
  const keep = (m: ComposerMedia) => !!m.existingId;
  return {
    ...draft,
    parts: draft.parts.map((p) => ({
      ...p,
      media: p.media.filter(keep).map((m) => ({ ...m, file: undefined })),
    })),
  };
}

export function hasContent(draft: ComposerDraft): boolean {
  return draft.parts.some((p) => p.text.trim() || p.media.length > 0);
}

export function saveLocalDraft(scope: string, draft: ComposerDraft): void {
  if (!hasContent(draft)) {
    clearLocalDraft(scope);
    return;
  }
  const savedAt = Date.now();
  memory.set(scope, { draft, savedAt });
  try {
    localStorage.setItem(
      storageKey(scope),
      JSON.stringify({ draft: stripFiles(draft), savedAt }),
    );
    memoryOnly.delete(scope);
  } catch {
    // private mode / quota: the in-memory copy still works this session
    memoryOnly.add(scope);
  }
}

function readStored(scope: string): Saved | null | "unavailable" {
  let raw: string | null;
  try {
    raw = localStorage.getItem(storageKey(scope));
  } catch {
    return "unavailable";
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Saved;
    if (
      !parsed ||
      typeof parsed.savedAt !== "number" ||
      Date.now() - parsed.savedAt > MAX_AGE_MS ||
      !parsed.draft ||
      !Array.isArray(parsed.draft.parts)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Most recent unsent draft for this workspace, if any.
 *
 * localStorage decides whether there is one, since every tab shares it: a
 * post sent (or replaced) in another tab must not come back here from this
 * tab's memory. The memory copy is used only when it is the save stored
 * there, because it still holds the attached files.
 */
export function loadLocalDraft(scope: string): Saved | null {
  const mem = memory.get(scope);
  const stored = readStored(scope);
  if (stored === "unavailable") return mem ?? null;
  // This tab's last save never reached storage: keep it unless another tab
  // has since stored something newer.
  if (mem && memoryOnly.has(scope) && (!stored || stored.savedAt <= mem.savedAt)) {
    return mem;
  }
  if (!stored) {
    memory.delete(scope);
    return null;
  }
  if (mem && mem.savedAt === stored.savedAt) return mem;
  memory.delete(scope);
  return stored;
}

/**
 * Drafts saved before the workspace id joined the key sit under
 * `composer:${basePath}`. Move one to the current key, once, when nothing is
 * saved there yet. It is adopted only if it names this workspace, or names
 * none and the user has exactly one (`workspaceCount`; unknown = skip), so a
 * draft never lands in another workspace. The original save time is kept, so
 * the expiry doesn't restart.
 */
export function adoptLegacyDraft(basePath: string, workspaceCount: number | undefined): void {
  const workspaceId = currentWorkspaceId(basePath);
  if (!workspaceId || loadLocalDraft(composerDraftScope(basePath))) return;
  const legacy = `composer:${basePath}`;
  const old = readStored(legacy);
  if (!old || old === "unavailable") return;
  if (old.workspaceId ? old.workspaceId !== workspaceId : workspaceCount !== 1) return;
  try {
    localStorage.setItem(
      storageKey(composerDraftScope(basePath)),
      JSON.stringify({ draft: old.draft, savedAt: old.savedAt }),
    );
    localStorage.removeItem(storageKey(legacy));
  } catch {
    // keep the legacy copy; the next load tries again
  }
}

/**
 * Second slot for a new post written while an older unsent one is kept in
 * the main slot (a prefilled composer, or a hand-off, met an earlier post the
 * person hasn't opened or discarded yet). Keeps the new post from being
 * lost on close without overwriting the older one.
 */
export function newerScope(scope: string): string {
  return `${scope}:newer`;
}

export function clearLocalDraft(scope: string): void {
  memory.delete(scope);
  memoryOnly.delete(scope);
  try {
    localStorage.removeItem(storageKey(scope));
  } catch {
    // ignore
  }
}

// ---- hand-off between composer instances ------------------------------------
// "Open full page" from the modal, and "Reopen" from a failed tray job, pass a
// complete draft (files included) to the next composer that mounts.

/**
 * Where the sending composer kept its post, so the receiving one goes on
 * saving to the same slot. Absent (a reopened post: it was sent, so it is
 * not saved anywhere) means the receiver works it out from what is saved.
 */
export type HandOffSlots = {
  /** An older unsent post sits in the main slot and must stay there. */
  keepsOlder: boolean;
  /** The post is saved in the `newerScope` slot. */
  ownsNewer: boolean;
};

export type PendingRestore = { draft: ComposerDraft; slots: HandOffSlots | null };

let pendingRestore: PendingRestore | null = null;
let restoreVersion = 0;

export function setPendingRestore(draft: ComposerDraft, slots?: HandOffSlots): void {
  pendingRestore = { draft, slots: slots ?? null };
  restoreVersion += 1;
}

/** Bumps on every hand-off; part of the page composer's key. */
export function pendingRestoreVersion(): number {
  return restoreVersion;
}

/** Non-destructive read (safe in StrictMode's double initializers). */
export function getPendingRestore(): PendingRestore | null {
  return pendingRestore;
}

/** Clear after the receiving composer has mounted. */
export function clearPendingRestore(draft?: ComposerDraft | null): void {
  if (!draft || pendingRestore?.draft === draft) pendingRestore = null;
}
