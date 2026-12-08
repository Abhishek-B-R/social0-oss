import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { coerceDate } from "@/lib/coerce-date.js";
import type { FastifyInstance } from "fastify";
import { db } from "../db/index.js";
import { listTotal } from "../lib/list-total.js";
import {
  connectedAccounts,
  mediaUploads,
  postPublications,
  posts,
} from "../db/schema.js";
import { releaseFreePost, reserveFreePost } from "../lib/plan-limits.js";
import {
  getPostDetail,
  likePattern,
  normalizePostsQuery,
} from "../lib/posts-list/posts-list-data.js";
import { clampInt } from "../lib/coerce-number.js";
import { postStatusEnum } from "../db/schema.js";
import { getValidToken } from "../lib/token-refresh.js";
import { isValidUUID } from "../lib/validation.js";
import {
  emitPostDeletedWebhook,
  emitPostScheduledWebhook,
} from "../lib/post-lifecycle-webhooks.js";
import { sanitizePostMetadata } from "../lib/post-metadata-sanitize.js";
import type { V1Scope } from "../lib/v1-workspace.js";
import {
  checkSelectedAccounts,
  SELECTED_ACCOUNT_OVER_PLAN_LIMIT_ERROR,
} from "../lib/post-account-refs.js";
import {
  checkPostMediaOwnership,
  validatePostMediaCounts,
} from "../lib/post-media-refs.js";
import {
  carryPostSource,
  withPostSource,
  type StoredPostSource,
} from "../lib/post-source.js";
import {
  createPublishTrackingId,
  enqueuePublishPost,
} from "../services/enqueue.js";
import {
  PostClaimLostError,
  PublishNotDispatchedError,
  PublishPartiallyDispatchedError,
} from "../services/publish-enqueue.js";

const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const SCHEDULE_FUTURE_GRACE_MS = 120_000;

function validateScheduledAt(scheduledAt: unknown): string | null {
  const date = coerceDate(scheduledAt);
  if (!date) return "scheduledAt must be a valid ISO datetime";
  const now = Date.now();
  const target = date.getTime();
  if (target < now - SCHEDULE_FUTURE_GRACE_MS) {
    return "scheduledAt must be in the future";
  }
  if (target > now + ONE_YEAR_MS) {
    return "scheduledAt must be within the next year";
  }
  return null;
}

/** Rows in `workspaceId` (null = the personal pool). */
function inWorkspace(
  column: typeof posts.workspaceId | typeof connectedAccounts.workspaceId,
  workspaceId: string | null,
) {
  return workspaceId ? eq(column, workspaceId) : isNull(column);
}

/** The post, if it is in this scope. */
function postInScope(postId: string, scope: V1Scope) {
  return and(
    eq(posts.id, postId),
    eq(posts.userId, scope.userId),
    inWorkspace(posts.workspaceId, scope.workspaceId),
  );
}

function normalizeUuid(id: string): string {
  return id.toLowerCase();
}

function normalizeUuidList(ids: string[]): string[] {
  return ids.map(normalizeUuid);
}

async function validateOwnedAccounts(
  { userId, workspaceId }: V1Scope,
  accountIds: string[],
): Promise<string | null> {
  if (accountIds.length === 0) {
    return "At least one platform account is required";
  }
  if (!accountIds.every((id) => isValidUUID(id))) {
    return "Invalid account ID format";
  }
  const normalizedIds = normalizeUuidList(accountIds);
  const owned = await db
    .select({ id: connectedAccounts.id, isActive: connectedAccounts.isActive })
    .from(connectedAccounts)
    .where(
      and(
        eq(connectedAccounts.userId, userId),
        inWorkspace(connectedAccounts.workspaceId, workspaceId),
        inArray(connectedAccounts.id, normalizedIds),
      ),
    );
  const check = checkSelectedAccounts(normalizedIds, owned);
  if (!check.ok) {
    return check.reason === "over_limit"
      ? SELECTED_ACCOUNT_OVER_PLAN_LIMIT_ERROR
      : "One or more accounts are invalid or do not belong to you";
  }
  return null;
}

/**
 * Media ids in the compiled metadata (thread parts, accountMedia) get the same
 * ownership check as `media`: the publish engine reads them too, and
 * `metadata` is taken from the request as-is.
 */
async function validateMetadataMedia(
  userId: string,
  metadata: Record<string, unknown> | null | undefined,
): Promise<string | null> {
  const check = await checkPostMediaOwnership(userId, [], metadata);
  if (check.ok) return null;
  return check.reason === "invalid_format"
    ? "Invalid media ID format"
    : "One or more media files are invalid or do not belong to you";
}

async function validateOwnedMedia(
  userId: string,
  mediaIds: string[],
): Promise<string | null> {
  if (mediaIds.length === 0) return null;
  if (!mediaIds.every((id) => isValidUUID(id))) {
    return "Invalid media ID format";
  }
  const normalizedIds = normalizeUuidList(mediaIds);
  const owned = await db
    .select({ id: mediaUploads.id })
    .from(mediaUploads)
    .where(
      and(
        eq(mediaUploads.userId, userId),
        inArray(mediaUploads.id, normalizedIds),
      ),
    );
  const ownedSet = new Set(owned.map((m) => m.id));
  if (!normalizedIds.every((id) => ownedSet.has(id))) {
    return "One or more media files are invalid or do not belong to you";
  }
  return null;
}

type V1PostForm = "text" | "image" | "video" | "collection";

const FORM_PLATFORMS: Record<V1PostForm, string[]> = {
  text: ["facebook", "bluesky", "twitter_x", "linkedin", "threads"],
  image: [
    "facebook",
    "bluesky",
    "twitter_x",
    "linkedin",
    "threads",
    "pinterest",
    "tiktok",
    "instagram",
  ],
  video: [
    "facebook",
    "bluesky",
    "twitter_x",
    "linkedin",
    "threads",
    "youtube",
    "pinterest",
    "tiktok",
    "instagram",
  ],
  collection: ["twitter_x", "threads", "instagram"],
};

function inferPostFormFromMimeTypes(mimeTypes: string[]): V1PostForm {
  if (mimeTypes.length === 0) return "text";
  const videoCount = mimeTypes.filter((m) => m.startsWith("video/")).length;
  const imageCount = mimeTypes.filter((m) => m.startsWith("image/")).length;
  const knownMediaCount = videoCount + imageCount;
  if (knownMediaCount > 1 && videoCount > 0) return "collection";
  if (videoCount === 1) return "video";
  return "image";
}

async function validateTargetsForMedia(
  userId: string,
  accountIds: string[],
  mediaIds: string[],
): Promise<string | null> {
  if (accountIds.length === 0) return "At least one platform account is required";

  const [accounts, media] = await Promise.all([
    db
      .select({ id: connectedAccounts.id, platform: connectedAccounts.platform })
      .from(connectedAccounts)
      .where(
        and(
          eq(connectedAccounts.userId, userId),
          inArray(connectedAccounts.id, accountIds),
        ),
      ),
    mediaIds.length
      ? db
          .select({ id: mediaUploads.id, mimeType: mediaUploads.mimeType })
          .from(mediaUploads)
          .where(
            and(
              eq(mediaUploads.userId, userId),
              inArray(mediaUploads.id, mediaIds),
            ),
          )
      : Promise.resolve([]),
  ]);

  const form = inferPostFormFromMimeTypes(media.map((m) => m.mimeType ?? ""));
  const allowed = new Set(FORM_PLATFORMS[form]);
  const unsupported = accounts.filter((a) => !allowed.has(a.platform));
  if (unsupported.length === 0) return null;

  const platform = unsupported[0]!.platform;
  const supported = FORM_PLATFORMS[form].join(", ");
  if (form === "collection" && platform === "youtube") {
    return `YouTube supports one video per post. You attached ${mediaIds.length} media items, so Social0 treats this as a collection. Remove extra media or publish the collection to: ${supported}.`;
  }
  return `${platform} does not support ${form} posts in Social0 (supported for this content: ${supported}).`;
}

/**
 * Take one free post atomically. Checking then incrementing let two concurrent
 * `/v1` calls both pass the read and both publish past the free-tier limit.
 */
async function reserveFreeQuota(userId: string) {
  const reservation = await reserveFreePost(userId);
  if (reservation.allowed) return { ok: true as const, reservation };
  return {
    ok: false as const,
    error:
      reservation.reason ?? "Free post limit reached. Upgrade to continue.",
  };
}

export type V1CreatePostInput = {
  content: string;
  platforms: string[];
  media?: string[];
  metadata?: Record<string, unknown>;
  platform_options?: Record<string, unknown>;
};

type TargetAccount = { id: string; platform: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function readBoolean(obj: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

/** A string array, or a comma-separated string. */
function readStringList(obj: Record<string, unknown>, keys: string[]): string[] | undefined {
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

function readMediaIds(obj: Record<string, unknown>): string[] | undefined {
  const value = obj.media ?? obj.media_ids ?? obj.mediaIds;
  if (!Array.isArray(value)) return undefined;
  const ids = value.filter((id): id is string => typeof id === "string");
  return ids.length > 0 ? normalizeUuidList(ids) : [];
}

function platformOption(
  options: Record<string, unknown>,
  ...keys: string[]
): Record<string, unknown> | null {
  for (const key of keys) {
    const value = asRecord(options[key]);
    if (value) return value;
  }
  return null;
}

function accountsForPlatform(accounts: TargetAccount[], platform: string): TargetAccount[] {
  return accounts.filter((account) => account.platform === platform);
}

function optionForAccount(
  platformOptions: Record<string, unknown>,
  accountId: string,
): Record<string, unknown> {
  const accountOverrides = asRecord(platformOptions.accounts)?.[accountId];
  return {
    ...platformOptions,
    ...(asRecord(accountOverrides) ?? {}),
  };
}

function setAccountContent(
  metadata: Record<string, unknown>,
  accountId: string,
  content: string | undefined,
) {
  if (!content) return;
  const current = asRecord(metadata.accountCaptions) ?? {};
  current[accountId] = content;
  metadata.accountCaptions = current;
}

function setAccountMedia(
  metadata: Record<string, unknown>,
  accountId: string,
  media: string[] | undefined,
) {
  if (!media) return;
  const current = asRecord(metadata.accountMedia) ?? {};
  current[accountId] = media;
  metadata.accountMedia = current;
}

function normalizeTikTokPrivacy(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toUpperCase();
  const aliases: Record<string, string> = {
    PUBLIC: "PUBLIC_TO_EVERYONE",
    EVERYONE: "PUBLIC_TO_EVERYONE",
    FRIENDS: "MUTUAL_FOLLOW_FRIENDS",
    FOLLOWERS: "FOLLOWER_OF_CREATOR",
    PRIVATE: "SELF_ONLY",
    ONLY_ME: "SELF_ONLY",
  };
  return aliases[normalized] ?? normalized;
}

async function createPinterestBoard(input: {
  accountId: string;
  name: string;
  privacy?: string;
}): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const accessToken = await getValidToken(input.accountId, "pinterest");
  const privacy = input.privacy === "PRIVATE" ? "PRIVATE" : "PUBLIC";
  const res = await fetch("https://api.pinterest.com/v5/boards", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: input.name, privacy }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    message?: string;
  };
  if (!res.ok || !data.id) {
    return {
      ok: false,
      error: data.message ?? `Pinterest board creation failed (HTTP ${res.status})`,
    };
  }
  return { ok: true, id: data.id };
}

async function compilePlatformOptions(input: {
  userId: string;
  accountIds: string[];
  mediaIds: string[];
  metadata?: Record<string, unknown>;
  platformOptions?: Record<string, unknown>;
}): Promise<{ ok: true; metadata: Record<string, unknown> | null } | { ok: false; error: string }> {
  const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
  const options = input.platformOptions;
  if (!options) return { ok: true, metadata: Object.keys(metadata).length ? metadata : null };

  const accountRows = await db
    .select({ id: connectedAccounts.id, platform: connectedAccounts.platform })
    .from(connectedAccounts)
    .where(
      and(
        eq(connectedAccounts.userId, input.userId),
        inArray(connectedAccounts.id, input.accountIds),
      ),
    );
  const targetAccounts = accountRows.map((account) => ({
    id: account.id,
    platform: account.platform,
  }));

  for (const [platform, aliases] of Object.entries({
    linkedin: ["linkedin"],
    facebook: ["facebook"],
    instagram: ["instagram"],
    youtube: ["youtube"],
    pinterest: ["pinterest"],
    tiktok: ["tiktok"],
    twitter_x: ["twitter_x", "twitter", "x"],
    threads: ["threads"],
    bluesky: ["bluesky"],
  })) {
    const platformConfig = platformOption(options, ...aliases);
    if (!platformConfig) continue;
    for (const account of accountsForPlatform(targetAccounts, platform)) {
      const accountConfig = optionForAccount(platformConfig, account.id);
      setAccountContent(metadata, account.id, readString(accountConfig, ["content", "caption"]));
      setAccountMedia(metadata, account.id, readMediaIds(accountConfig));
    }
  }

  const accountMedia = asRecord(metadata.accountMedia);
  if (accountMedia) {
    const allMediaIds = [
      ...new Set(
        Object.values(accountMedia)
          .flatMap((value) => (Array.isArray(value) ? value : []))
          .filter((id): id is string => typeof id === "string"),
      ),
    ];
    const mediaErr = await validateOwnedMedia(input.userId, allMediaIds);
    if (mediaErr) return { ok: false, error: mediaErr };
  }

  const youtube = platformOption(options, "youtube");
  if (youtube) {
    const title = readString(youtube, ["title", "video_title"]);
    const privacy = readString(youtube, ["privacy", "privacy_status", "privacyStatus", "visibility"])?.toLowerCase();
    if (privacy && !["public", "unlisted", "private"].includes(privacy)) {
      return { ok: false, error: "youtube.privacy must be public, unlisted or private" };
    }
    const madeForKids = readBoolean(youtube, ["made_for_kids", "madeForKids", "self_declared_made_for_kids"]);
    const tags = readStringList(youtube, ["tags"]);
    const yt = {
      ...(asRecord(metadata.youtube) ?? {}),
      ...(title ? { title: title.slice(0, 100) } : {}),
      ...(privacy ? { privacy } : {}),
      ...(madeForKids !== undefined ? { madeForKids } : {}),
      ...(tags ? { tags } : {}),
    };
    if (Object.keys(yt).length > 0) metadata.youtube = yt;
  }

  const x = platformOption(options, "twitter_x", "twitter", "x");
  if (x) {
    const madeWithAi = readBoolean(x, ["madeWithAi", "made_with_ai", "is_ai_generated", "ai_generated"]);
    const paidPartnership = readBoolean(x, ["paidPartnership", "paid_partnership"]);
    const rawReply = readString(x, ["reply_settings", "replySettings", "who_can_reply"]);
    const replySettings =
      rawReply === undefined || rawReply === "everyone"
        ? undefined
        : rawReply === "following" || rawReply === "mentionedUsers"
          ? rawReply
          : rawReply === "mentioned_users" || rawReply === "mentioned"
            ? "mentionedUsers"
            : null;
    if (replySettings === null) {
      return { ok: false, error: "x.reply_settings must be everyone, following or mentionedUsers" };
    }
    if (madeWithAi !== undefined || paidPartnership !== undefined || replySettings) {
      metadata.x = {
        ...(asRecord(metadata.x) ?? {}),
        ...(madeWithAi !== undefined ? { madeWithAi } : {}),
        ...(paidPartnership !== undefined ? { paidPartnership } : {}),
        ...(replySettings ? { replySettings } : {}),
      };
    }
  }

  const pinterest = platformOption(options, "pinterest");
  if (pinterest) {
    const pinterestMeta = asRecord(metadata.pinterest) ?? {};
    for (const account of accountsForPlatform(targetAccounts, "pinterest")) {
      const accountConfig = optionForAccount(pinterest, account.id);
      let boardId = readString(accountConfig, ["board_id", "boardId"]);
      const createBoard = asRecord(accountConfig.create_board ?? accountConfig.createBoard);
      if (!boardId && createBoard) {
        const name = readString(createBoard, ["name", "title"]);
        if (!name) return { ok: false, error: "Pinterest create_board.name is required" };
        const created = await createPinterestBoard({
          accountId: account.id,
          name,
          privacy: readString(createBoard, ["privacy"])?.toUpperCase(),
        });
        if (!created.ok) return created;
        boardId = created.id;
      }
      const title = readString(accountConfig, ["title"]);
      const link = readString(accountConfig, ["link", "destination_link", "destinationLink", "url"]);
      if (boardId || title || link) {
        pinterestMeta[account.id] = {
          ...(asRecord(pinterestMeta[account.id]) ?? {}),
          ...(boardId ? { boardId } : {}),
          ...(title ? { title: title.slice(0, 100) } : {}),
          ...(link ? { link } : {}),
        };
      }
    }
    if (Object.keys(pinterestMeta).length > 0) metadata.pinterest = pinterestMeta;
  }

  const instagram = platformOption(options, "instagram");
  if (instagram) {
    const instagramMeta = asRecord(metadata.instagram) ?? {};
    for (const account of accountsForPlatform(targetAccounts, "instagram")) {
      const accountConfig = optionForAccount(instagram, account.id);
      const coverImageUrl = readString(accountConfig, ["cover_image_url", "coverImageUrl", "cover_url", "coverUrl"]);
      const isTrialReel = readBoolean(accountConfig, ["trial_reel", "trialReel", "isTrialReel"]);
      const firstComment = readString(accountConfig, ["first_comment", "firstComment"]);
      const collaborators = readStringList(accountConfig, ["collaborators"]);
      if (collaborators && collaborators.length > 3) {
        return { ok: false, error: "instagram.collaborators allows at most 3 usernames" };
      }
      if (coverImageUrl || isTrialReel !== undefined || firstComment || collaborators) {
        instagramMeta[account.id] = {
          ...(asRecord(instagramMeta[account.id]) ?? {}),
          ...(coverImageUrl ? { coverImageUrl } : {}),
          ...(isTrialReel !== undefined ? { isTrialReel } : {}),
          ...(firstComment ? { firstComment: firstComment.slice(0, 2200) } : {}),
          ...(collaborators ? { collaborators } : {}),
        };
      }
    }
    if (Object.keys(instagramMeta).length > 0) metadata.instagram = instagramMeta;
  }

  const tiktok = platformOption(options, "tiktok");
  if (tiktok) {
    const tiktokMeta = asRecord(metadata.tiktok) ?? {};
    for (const account of accountsForPlatform(targetAccounts, "tiktok")) {
      const accountConfig = optionForAccount(tiktok, account.id);
      const existing = asRecord(tiktokMeta[account.id]) ?? {};
      const allowComments = readBoolean(accountConfig, ["allow_comments", "allowComments"]);
      const allowDuet = readBoolean(accountConfig, ["allow_duet", "allowDuet"]);
      const allowStitch = readBoolean(accountConfig, ["allow_stitch", "allowStitch"]);
      const brandOrganic = readBoolean(accountConfig, ["brand_organic", "brandOrganic", "your_brand", "yourBrand"]);
      const brandContent = readBoolean(accountConfig, ["brand_content", "brandContent", "paid_partnership", "paidPartnership"]);
      const commercialDisclosure = readBoolean(accountConfig, [
        "brand_content_toggle",
        "brandContentToggle",
        "commercial_disclosure",
        "commercialDisclosure",
        "disclose_commercial_content",
      ]);
      const privacyLevel =
        normalizeTikTokPrivacy(readString(accountConfig, ["privacy_level", "privacyLevel", "privacy"])) ??
        (typeof existing.privacy_level === "string" ? existing.privacy_level : "PUBLIC_TO_EVERYONE");
      const videoTitle =
        readString(accountConfig, ["video_title", "videoTitle", "title"]) ??
        (typeof existing.video_title === "string" ? existing.video_title : "");
      const disableComment =
        readBoolean(accountConfig, ["disable_comment", "disableComment"]) ??
        (allowComments === undefined
          ? existing.disable_comment === true
          : !allowComments);
      const disableDuet =
        readBoolean(accountConfig, ["disable_duet", "disableDuet"]) ??
        (allowDuet === undefined ? existing.disable_duet === true : !allowDuet);
      const disableStitch =
        readBoolean(accountConfig, ["disable_stitch", "disableStitch"]) ??
        (allowStitch === undefined ? existing.disable_stitch === true : !allowStitch);
      const resolvedBrandOrganic =
        brandOrganic ?? (existing.brand_organic === true);
      const resolvedBrandContent =
        brandContent ?? (existing.brand_content === true);
      tiktokMeta[account.id] = {
        ...existing,
        privacy_level: privacyLevel,
        video_title: videoTitle.slice(0, 85),
        disable_comment: disableComment,
        disable_duet: disableDuet,
        disable_stitch: disableStitch,
        brand_content_toggle:
          commercialDisclosure ??
          (existing.brand_content_toggle === true ||
            resolvedBrandOrganic ||
            resolvedBrandContent),
        brand_organic: resolvedBrandOrganic,
        brand_content: resolvedBrandContent,
        post_as_draft:
          readBoolean(accountConfig, ["post_as_draft", "postAsDraft", "draft"]) ??
          existing.post_as_draft === true,
        mark_ai_generated:
          readBoolean(accountConfig, ["mark_ai_generated", "markAiGenerated", "is_ai_generated", "isAiGenerated"]) ??
          existing.mark_ai_generated === true,
        tiktok_post_consent:
          readBoolean(accountConfig, ["tiktok_post_consent", "tiktokPostConsent"]) ??
          (typeof existing.tiktok_post_consent === "boolean"
            ? existing.tiktok_post_consent
            : true),
      };
    }
    if (Object.keys(tiktokMeta).length > 0) metadata.tiktok = tiktokMeta;
  }

  return { ok: true, metadata: Object.keys(metadata).length ? metadata : null };
}

/** Server-side context for creation; never read from the request body. */
export type V1CreateOptions = {
  /** Who is creating the post (API key / CLI / MCP); stamped on metadata.source. */
  source?: StoredPostSource | null;
};

export async function v1CreateDraft(
  scope: V1Scope,
  input: V1CreatePostInput,
  opts: V1CreateOptions = {},
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const { userId } = scope;
  const content = input.content?.trim() ?? "";
  if (!content && (!input.media || input.media.length === 0)) {
    return { ok: false, error: "content or media is required" };
  }

  const accountErr = await validateOwnedAccounts(scope, input.platforms);
  if (accountErr) return { ok: false, error: accountErr };

  const mediaIds = normalizeUuidList(input.media ?? []);
  const mediaErr = await validateOwnedMedia(userId, mediaIds);
  if (mediaErr) return { ok: false, error: mediaErr };

  const uniqueAccounts = [...new Set(normalizeUuidList(input.platforms))];
  const targetErr = await validateTargetsForMedia(userId, uniqueAccounts, mediaIds);
  if (targetErr) return { ok: false, error: targetErr };

  const compiled = await compilePlatformOptions({
    userId,
    accountIds: uniqueAccounts,
    mediaIds,
    metadata: input.metadata,
    platformOptions: input.platform_options,
  });
  if (!compiled.ok) return compiled;
  const metadataMediaErr = await validateMetadataMedia(userId, compiled.metadata);
  if (metadataMediaErr) return { ok: false, error: metadataMediaErr };
  // Same ceiling the publish engine applies: fail on save, not at publish.
  const mediaCountErr = validatePostMediaCounts(mediaIds, compiled.metadata);
  if (mediaCountErr) return { ok: false, error: mediaCountErr };

  // Pipeline claim keys and `source` are server-owned: strip what the caller
  // sent, then stamp who actually made this post.
  const cleaned = carryPostSource(sanitizePostMetadata(compiled.metadata), null);
  // One transaction, like the dashboard's createPost: a failure between the
  // two inserts used to leave a post with no publications, which nothing can
  // publish and every list shows as a draft with no networks.
  const id = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(posts)
      .values({
        userId,
        createdByUserId: scope.actorUserId,
        workspaceId: scope.workspaceId,
        originalContent: content,
        finalContent: content,
        status: "draft",
        mediaIds,
        metadata: opts.source ? withPostSource(cleaned, opts.source) : cleaned,
      })
      .returning({ id: posts.id });
    if (!row) return null;

    await tx.insert(postPublications).values(
      uniqueAccounts.map((connectedAccountId) => ({
        postId: row.id,
        connectedAccountId,
        status: "pending" as const,
      })),
    );
    return row.id;
  });

  if (!id) return { ok: false, error: "Failed to create post" };
  return { ok: true, id };
}

/** Deepest page a list call may ask for; past this OFFSET is just a full scan. */
const V1_LIST_MAX_PAGE = 10_000;

type PostStatus = (typeof postStatusEnum.enumValues)[number];

function isPostStatus(value: string): value is PostStatus {
  return (postStatusEnum.enumValues as readonly string[]).includes(value);
}

export async function v1ListPosts(
  { userId, workspaceId }: V1Scope,
  opts: {
    page?: number;
    limit?: number;
    status?: string;
    platform?: string;
    connectedAccountId?: string;
    search?: string;
  },
) {
  // clampInt, not Math.max/min: those pass NaN (`?limit=abc`) straight
  // through, and drizzle then drops LIMIT/OFFSET and returns every row.
  const page = clampInt(opts.page, 1, V1_LIST_MAX_PAGE, 1);
  const limit = clampInt(opts.limit, 1, 100, 20);
  const offset = (page - 1) * limit;

  if (opts.status && !isPostStatus(opts.status)) {
    return {
      ok: false as const,
      error: `status must be one of: ${postStatusEnum.enumValues.join(", ")}`,
    };
  }
  if (opts.connectedAccountId && !isValidUUID(opts.connectedAccountId)) {
    return { ok: false as const, error: "connected_account_id must be a UUID" };
  }

  const conditions = [eq(posts.userId, userId), inWorkspace(posts.workspaceId, workspaceId)];

  if (opts.status) {
    conditions.push(eq(posts.status, opts.status as PostStatus));
  }

  const search = normalizePostsQuery(opts.search);
  if (search) {
    const q = likePattern(search);
    conditions.push(
      or(
        ilike(posts.originalContent, q),
        ilike(posts.finalContent, q),
      )!,
    );
  }

  if (opts.platform) {
    conditions.push(
      sql`EXISTS (
        SELECT 1 FROM post_publications pp
        INNER JOIN connected_accounts ca ON ca.id = pp.connected_account_id
        WHERE pp.post_id = ${posts.id} AND ca.platform = ${opts.platform}
      )`,
    );
  }

  if (opts.connectedAccountId) {
    conditions.push(
      sql`EXISTS (
        SELECT 1 FROM post_publications pp
        WHERE pp.post_id = ${posts.id}
          AND pp.connected_account_id = ${opts.connectedAccountId}::uuid
      )`,
    );
  }

  const where = and(...conditions);

  const rows = await db
    .select({
      id: posts.id,
      content: posts.finalContent,
      status: posts.status,
      scheduledAt: posts.scheduledAt,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
      mediaIds: posts.mediaIds,
    })
    .from(posts)
    .where(where)
    // id breaks createdAt ties, so offset pages never repeat or skip a post.
    .orderBy(desc(posts.createdAt), desc(posts.id))
    .limit(limit)
    .offset(offset);

  const total = await listTotal(offset, limit, rows.length, async () => {
    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(posts)
      .where(where);
    return countRow?.count ?? 0;
  });

  return {
    data: rows.map((p) => ({
      id: p.id,
      content: p.content,
      status: p.status,
      scheduled_at: p.scheduledAt?.toISOString() ?? null,
      created_at: p.createdAt?.toISOString() ?? null,
      updated_at: p.updatedAt?.toISOString() ?? null,
      media_ids: p.mediaIds ?? [],
    })),
    pagination: {
      page,
      limit,
      total,
      total_pages: Math.ceil(total / limit),
    },
  };
}

export async function v1GetPost({ userId, workspaceId }: V1Scope, postId: string) {
  if (!isValidUUID(postId)) return null;
  const detail = await getPostDetail(postId, userId, workspaceId);
  if (!detail) return null;

  return {
    id: detail.post.id,
    content: detail.post.originalContent,
    status: detail.post.status,
    scheduled_at: detail.post.scheduledAt?.toISOString() ?? null,
    created_at: detail.post.createdAt?.toISOString() ?? null,
    failure_reason: detail.post.failureReason ?? null,
    media_ids: detail.post.mediaIds ?? [],
    metadata: detail.post.metadata ?? null,
    platforms: detail.publications.map((p) => ({
      publication_id: p.publicationId,
      connected_account_id: p.connectedAccountId,
      platform: p.platform,
      status: p.status,
      platform_post_id: p.platformPostId ?? null,
      platform_post_url: p.platformPostUrl ?? null,
      published_at: p.publishedAt?.toISOString() ?? null,
      error: p.lastError ?? null,
    })),
  };
}

export async function v1UpdateDraft(
  scope: V1Scope,
  postId: string,
  input: Partial<V1CreatePostInput>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { userId } = scope;
  if (!isValidUUID(postId)) return { ok: false, error: "Invalid post ID" };

  const [existing] = await db
    .select({
      id: posts.id,
      status: posts.status,
      mediaIds: posts.mediaIds,
      metadata: posts.metadata,
    })
    .from(posts)
    .where(postInScope(postId, scope))
    .limit(1);

  if (!existing) return { ok: false, error: "Post not found" };
  if (existing.status !== "draft" && existing.status !== "scheduled") {
    return { ok: false, error: "Only draft or scheduled posts can be updated" };
  }

  const updates: Partial<typeof posts.$inferInsert> = { updatedAt: new Date() };
  const existingPublications = input.platforms
    ? []
    : await db
        .select({ connectedAccountId: postPublications.connectedAccountId })
        .from(postPublications)
        .where(eq(postPublications.postId, postId));
  const finalMediaIds = normalizeUuidList(input.media ?? existing.mediaIds ?? []);
  const finalAccountIds =
    (input.platforms ? normalizeUuidList(input.platforms) : undefined) ??
    existingPublications
      .map((p) => p.connectedAccountId)
      .filter((id): id is string => typeof id === "string");

  if (input.content !== undefined) {
    const trimmed = input.content.trim();
    if (!trimmed && finalMediaIds.length === 0) {
      return { ok: false, error: "content or media is required" };
    }
    updates.originalContent = trimmed;
    updates.finalContent = trimmed;
  }

  if (input.media !== undefined) {
    const normalizedMedia = normalizeUuidList(input.media);
    const mediaErr = await validateOwnedMedia(userId, normalizedMedia);
    if (mediaErr) return { ok: false, error: mediaErr };
    updates.mediaIds = normalizedMedia;
  }

  if (input.platforms) {
    const accountErr = await validateOwnedAccounts(scope, normalizeUuidList(input.platforms));
    if (accountErr) return { ok: false, error: accountErr };
  }

  if (input.platforms || input.media) {
    const targetErr = await validateTargetsForMedia(userId, finalAccountIds, finalMediaIds);
    if (targetErr) return { ok: false, error: targetErr };
  }

  if (input.metadata !== undefined || input.platform_options !== undefined) {
    const compiled = await compilePlatformOptions({
      userId,
      accountIds: finalAccountIds,
      mediaIds: finalMediaIds,
      metadata:
        input.metadata ??
        (existing.metadata && typeof existing.metadata === "object"
          ? (existing.metadata as Record<string, unknown>)
          : undefined),
      platformOptions: input.platform_options,
    });
    if (!compiled.ok) return compiled;
    const metadataMediaErr = await validateMetadataMedia(userId, compiled.metadata);
    if (metadataMediaErr) return { ok: false, error: metadataMediaErr };
    // Replacing metadata must not drop (or let the caller rewrite) `source`
    // or the pipeline's one-shot claim keys.
    updates.metadata = carryPostSource(
      sanitizePostMetadata(compiled.metadata),
      existing.metadata,
    );
  }

  if (updates.mediaIds !== undefined || updates.metadata !== undefined) {
    const nextMetadata = updates.metadata ?? existing.metadata;
    const mediaCountErr = validatePostMediaCounts(
      updates.mediaIds ?? existing.mediaIds,
      nextMetadata && typeof nextMetadata === "object"
        ? (nextMetadata as Record<string, unknown>)
        : null,
    );
    if (mediaCountErr) return { ok: false, error: mediaCountErr };
  }

  const uniqueAccounts = input.platforms
    ? [...new Set(normalizeUuidList(input.platforms))]
    : null;
  const previousStatus = existing.status;
  // Conditional on the status read above, as the dashboard's edit is: a
  // scheduled post the cron claimed in the meantime (now `publishing`, its
  // publication ids dispatched) must not have those rows deleted and replaced
  // by `pending` ones nobody sends. One transaction, so a failed insert (an
  // account disconnected meanwhile) cannot leave the post with no targets.
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(posts)
      .set(updates)
      .where(and(eq(posts.id, postId), eq(posts.status, previousStatus)))
      .returning({ id: posts.id });
    if (!row) return false;

    if (uniqueAccounts) {
      await tx
        .delete(postPublications)
        .where(eq(postPublications.postId, postId));
      await tx.insert(postPublications).values(
        uniqueAccounts.map((connectedAccountId) => ({
          postId,
          connectedAccountId,
          status: "pending" as const,
        })),
      );
    }
    return true;
  });
  if (!updated) {
    return { ok: false, error: "Only draft or scheduled posts can be updated" };
  }

  return { ok: true };
}

export async function v1DeletePost(
  scope: V1Scope,
  postId: string,
  /** `false` when rolling back a post the caller never got to see. */
  opts: { notify?: boolean } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isValidUUID(postId)) return { ok: false, error: "Invalid post ID" };

  const [existing] = await db
    .select({ id: posts.id, status: posts.status })
    .from(posts)
    .where(postInScope(postId, scope))
    .limit(1);

  if (!existing) return { ok: false, error: "Post not found" };
  if (existing.status !== "draft" && existing.status !== "scheduled") {
    return { ok: false, error: "Only draft or scheduled posts can be deleted" };
  }

  // The status check above is a read: the cron (or a publish call) can claim
  // the post before the delete runs. Lock the row with the status re-checked,
  // as the dashboard's delete does, so a post that just started publishing
  // keeps its publications, and a claim racing this delete waits and then
  // matches nothing. One transaction, so a failure part-way leaves the post
  // whole.
  const deleted = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: posts.id })
      .from(posts)
      .where(
        and(
          postInScope(postId, scope),
          inArray(posts.status, ["draft", "scheduled"]),
        ),
      )
      .for("update");
    if (!locked) return false;

    await tx.delete(postPublications).where(eq(postPublications.postId, postId));
    await tx.delete(posts).where(eq(posts.id, postId));
    return true;
  });
  if (!deleted) {
    return { ok: false, error: "Only draft or scheduled posts can be deleted" };
  }

  if (opts.notify !== false) emitPostDeletedWebhook(scope.userId, postId);

  return { ok: true };
}

export async function v1SchedulePost(
  scope: V1Scope,
  postId: string,
  scheduledAt: string,
): Promise<{ ok: true; scheduled_at: string } | { ok: false; error: string }> {
  const { userId } = scope;
  if (!isValidUUID(postId)) return { ok: false, error: "Invalid post ID" };

  const scheduleErr = validateScheduledAt(scheduledAt);
  if (scheduleErr) return { ok: false, error: scheduleErr };

  const [existing] = await db
    .select({ id: posts.id, status: posts.status })
    .from(posts)
    .where(postInScope(postId, scope))
    .limit(1);

  if (!existing) return { ok: false, error: "Post not found" };
  if (existing.status !== "draft" && existing.status !== "scheduled") {
    return { ok: false, error: "Only draft or scheduled posts can be scheduled" };
  }

  const scheduleQuota =
    existing.status === "draft" ? await reserveFreeQuota(userId) : null;
  if (scheduleQuota && !scheduleQuota.ok) {
    return { ok: false, error: scheduleQuota.error };
  }

  const at = coerceDate(scheduledAt)!;
  // Conditional on the status read above: a post the cron (or a publish call)
  // claimed in the meantime is `publishing` and must not be reset to
  // `scheduled` under its running deliveries. A concurrent schedule of the
  // same draft also loses here, so only one of them keeps its free post.
  let rescheduled: { id: string } | undefined;
  try {
    [rescheduled] = await db
      .update(posts)
      .set({
        status: "scheduled",
        scheduledAt: at,
        updatedAt: new Date(),
      })
      .where(and(eq(posts.id, postId), eq(posts.status, existing.status)))
      .returning({ id: posts.id });
  } catch (err) {
    if (scheduleQuota?.ok) await releaseFreePost(scheduleQuota.reservation, userId);
    throw err;
  }
  if (!rescheduled) {
    if (scheduleQuota?.ok) await releaseFreePost(scheduleQuota.reservation, userId);
    return { ok: false, error: "Only draft or scheduled posts can be scheduled" };
  }

  emitPostScheduledWebhook(userId, postId, at);

  return { ok: true, scheduled_at: at.toISOString() };
}

const POST_ALREADY_PUBLISHING = "Post is already publishing";
const POST_NOT_PUBLISHABLE = "Post not found or not publishable";

/** Nothing went out; the post is where it was, so retrying is safe. */
export const V1_PUBLISH_NOT_DISPATCHED_ERROR =
  "Couldn't reach the publishing service. Nothing was published; try again.";

export const V1_PARTIAL_FAN_OUT_WARNING =
  "Some accounts couldn't be queued. They're marked failed on the post, so retry them from there; the rest are publishing under this job.";

export type V1PublishResult =
  | {
      ok: true;
      tracking_id: string;
      status: string;
      stream_url: string;
      /** Set when only part of the fan-out went out; see `V1_PARTIAL_FAN_OUT_WARNING`. */
      warning?: string;
    }
  | {
      ok: false;
      error: string;
      /**
       * The publish service could not be reached and nothing went out. The
       * route answers 503 (not stored under an Idempotency-Key), since a retry
       * is safe and is what the client should do.
       */
      unavailable?: true;
    };

export async function v1PublishPost(
  app: FastifyInstance,
  scope: V1Scope,
  postId: string,
  connectedAccountIds?: string[],
): Promise<V1PublishResult> {
  const { userId } = scope;
  if (!isValidUUID(postId)) return { ok: false, error: "Invalid post ID" };

  const [existing] = await db
    .select({ id: posts.id, status: posts.status })
    .from(posts)
    .where(postInScope(postId, scope))
    .limit(1);

  if (!existing) return { ok: false, error: "Post not found" };
  // Its deliveries are already queued or running: a client retrying this call
  // after a timeout must not fan them out a second time.
  if (existing.status === "publishing") {
    return { ok: false, error: POST_ALREADY_PUBLISHING };
  }

  const publishQuota =
    existing.status === "draft" ? await reserveFreeQuota(userId) : null;
  if (publishQuota && !publishQuota.ok) {
    return { ok: false, error: publishQuota.error };
  }
  const refund = async () => {
    if (!publishQuota?.ok) return;
    await releaseFreePost(publishQuota.reservation, userId).catch((err) =>
      console.error("v1PublishPost: free post release failed", err),
    );
  };

  const trackingId = createPublishTrackingId();
  const queued = {
    ok: true as const,
    tracking_id: trackingId,
    status: "queued",
    stream_url: `/v1/jobs/${trackingId}/stream`,
  };

  // Only a publish that sent nothing and left the post a draft is refunded:
  // the next Publish charges that draft again. Once anything is in flight, or
  // the post was failed (retried for free), the charge stands.
  try {
    const job = await enqueuePublishPost(
      app,
      { postId, userId, trackingId, connectedAccountIds },
      { trackingId },
    );
    if (job.enqueued === 0) {
      return { ok: false, error: POST_NOT_PUBLISHABLE };
    }
  } catch (err) {
    // Another request (or the scheduled cron) claimed the post between the
    // read above and the claim: this call sent nothing, so its charge goes back.
    if (err instanceof PostClaimLostError) {
      await refund();
      return { ok: false, error: POST_ALREADY_PUBLISHING };
    }
    // Part of the fan-out went out (e.g. a server-side X/TikTok job started
    // before the next platform's CF enqueue failed). The rest are failed on
    // the post and it stays `publishing`. Answering 5xx here sent clients to
    // resubmit — and `POST /v1/posts/publish` then created a second post and
    // published it again to the accounts the first one reached. Hand back the
    // job to follow instead, as the dashboard does (`enqueueCommittedPost`).
    if (err instanceof PublishPartiallyDispatchedError) {
      console.error("v1PublishPost: partial fan-out", postId, err);
      return { ...queued, warning: V1_PARTIAL_FAN_OUT_WARNING };
    }
    if (err instanceof PublishNotDispatchedError) {
      if (err.postStatus === "draft" || err.postStatus === "unchanged") {
        await refund();
      }
      if (err.message.includes("No publication targets")) {
        return { ok: false, error: POST_NOT_PUBLISHABLE };
      }
      console.error("v1PublishPost: nothing dispatched", postId, err);
      return { ok: false, error: V1_PUBLISH_NOT_DISPATCHED_ERROR, unavailable: true };
    }
    throw err;
  }

  return queued;
}

export async function v1CreateAndPublish(
  app: FastifyInstance,
  scope: V1Scope,
  input: V1CreatePostInput,
  opts: V1CreateOptions = {},
): Promise<
  | {
      ok: true;
      post_id: string;
      tracking_id: string;
      stream_url: string;
      warning?: string;
    }
  | Extract<V1PublishResult, { ok: false }>
> {
  const created = await v1CreateDraft(scope, input, opts);
  if (!created.ok) return created;

  // Every `ok: false` from `v1PublishPost` means nothing of this post went
  // out (and its free post was refunded), so the draft it was made for goes
  // too: a retry creates a fresh one instead of leaving an orphan behind.
  const published = await v1PublishPost(app, scope, created.id);
  if (!published.ok) {
    await v1DeletePost(scope, created.id, { notify: false });
    return published;
  }

  return {
    ok: true,
    post_id: created.id,
    tracking_id: published.tracking_id,
    stream_url: published.stream_url,
    ...(published.warning ? { warning: published.warning } : {}),
  };
}

export async function v1CreateAndSchedule(
  scope: V1Scope,
  input: V1CreatePostInput & { scheduledAt: string },
  opts: V1CreateOptions = {},
): Promise<
  | { ok: true; post_id: string; scheduled_at: string }
  | { ok: false; error: string }
> {
  const scheduleErr = validateScheduledAt(input.scheduledAt);
  if (scheduleErr) return { ok: false, error: scheduleErr };

  const created = await v1CreateDraft(scope, input, opts);
  if (!created.ok) return created;

  const scheduled = await v1SchedulePost(scope, created.id, input.scheduledAt);
  if (!scheduled.ok) {
    await v1DeletePost(scope, created.id, { notify: false });
    return scheduled;
  }

  return {
    ok: true,
    post_id: created.id,
    scheduled_at: scheduled.scheduled_at,
  };
}
