/**
 * Readers for /v1 `platform_options`. Callers send snake_case or camelCase,
 * so each reader takes a list of accepted keys.
 */

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function readBoolean(obj: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

/** A string array, or a comma-separated string. */
export function readStringList(obj: Record<string, unknown>, keys: string[]): string[] | undefined {
  for (const key of keys) {
    const value = obj[key];
    const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
    if (!list) continue;
    return list
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return undefined;
}

/** Per-account Instagram options, as saved on `posts.metadata.instagram[accountId]`. */
export type InstagramAccountOptions = {
  coverImageUrl?: string;
  isTrialReel?: boolean;
  firstComment?: string;
  collaborators?: string[];
  isStory?: boolean;
};

export function parseInstagramAccountOptions(
  accountConfig: Record<string, unknown>,
): { ok: true; options: InstagramAccountOptions | null } | { ok: false; error: string } {
  const coverImageUrl = readString(accountConfig, ["cover_image_url", "coverImageUrl", "cover_url", "coverUrl"]);
  const isTrialReel = readBoolean(accountConfig, ["trial_reel", "trialReel", "isTrialReel"]);
  const firstComment = readString(accountConfig, ["first_comment", "firstComment"]);
  const collaborators = readStringList(accountConfig, ["collaborators"]);
  const isStory = readBoolean(accountConfig, ["story", "is_story", "isStory"]);
  if (collaborators && collaborators.length > 3) {
    return { ok: false, error: "instagram.collaborators allows at most 3 usernames" };
  }
  if (!coverImageUrl && isTrialReel === undefined && !firstComment && !collaborators && isStory === undefined) {
    return { ok: true, options: null };
  }
  return {
    ok: true,
    options: {
      ...(coverImageUrl ? { coverImageUrl } : {}),
      ...(isTrialReel !== undefined ? { isTrialReel } : {}),
      ...(firstComment ? { firstComment: firstComment.slice(0, 2200) } : {}),
      ...(collaborators ? { collaborators } : {}),
      ...(isStory !== undefined ? { isStory } : {}),
    },
  };
}
