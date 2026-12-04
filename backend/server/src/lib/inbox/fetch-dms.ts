/**
 * Live DM fetchers. Failures degrade - never throw past the dispatcher.
 * Instagram, X, Bluesky, TikTok Business Messaging.
 */

import { TwitterApi } from "twitter-api-v2";
import { env } from "../env.js";
import { jsonGet } from "../http-json.js";
import { graphApiError, isGraphPermissionError } from "../graph-api-errors.js";
import {
  rethrowIfRateLimited,
  throwIfPlatformRateLimited,
} from "../platform-rate-limit.js";
import { inDateWindow } from "../date-window.js";
import {
  graphPictureUrl,
  instagramDmPeer,
  instagramProfilePicUrl,
  instagramDmWithinReplyWindow,
  instagramSelfIgsid,
  isInboxSelfActor,
  type InboxAttachment,
  type InboxDmMessage,
  type InboxDmThread,
} from "./types.js";
import { inboxDmMediaKinds } from "./media-capabilities.js";
import { blueskySession, blueskySessionAfter401 } from "./bluesky-session.js";
import {
  parseGraphAttachments,
  withMediaFallback,
  xMediaToAttachment,
  type XMediaLike,
} from "./parse-attachment.js";
import { mapPool } from "../map-pool.js";
import { redis } from "../redis.js";
import { withRedisTimeout } from "../redis-safe.js";
import {
  isTikTokBmOwnMessage,
  tiktokBmConversations,
  tiktokBmCursor,
  tiktokBmData,
  tiktokBmErrorMessage,
  tiktokBmGet,
  tiktokBmListFailed,
  tiktokBmPost,
  type TikTokBmEnvelope,
} from "./tiktok-bm.js";

export type DmAccount = {
  id: string;
  platform: string;
  platformUserId: string;
  platformUsername: string | null;
  ownerUserId?: string;
  profileImageUrl?: string | null;
  accessToken: string;
  accessSecret?: string | null;
};

export type DmListFetchResult = {
  threads: InboxDmThread[];
  status: "ok" | "scope_missing" | "unsupported" | "error";
  error?: string;
  missingScopes?: string[];
};

export type DmThreadFetchResult = {
  /** One page of messages, oldest first. */
  messages: InboxDmMessage[];
  thread?: InboxDmThread;
  /**
   * Opaque platform cursor for the next OLDER page, or null when this page
   * reaches the start of the conversation.
   */
  nextCursor?: string | null;
  status: "ok" | "scope_missing" | "unsupported" | "error";
  error?: string;
  missingScopes?: string[];
};

type GraphPerson = {
  id?: string;
  name?: string;
  username?: string;
  picture?: unknown;
};

function threadMeta(
  account: DmAccount,
  partial: Omit<
    InboxDmThread,
    "platform" | "accountId" | "accountLabel" | "accountProfileImageUrl" | "mediaKinds"
  >,
): InboxDmThread {
  return {
    platform: account.platform,
    accountId: account.id,
    accountLabel: account.platformUsername,
    accountProfileImageUrl: account.profileImageUrl ?? null,
    mediaKinds: inboxDmMediaKinds(account.platform),
    ...partial,
  };
}

const GRAPH_MSG_ATTACHMENT_FIELDS =
  "attachments{type,mime_type,image_data,video_data,payload,file_url}";

function personAvatar(person: GraphPerson | undefined): string | null {
  return graphPictureUrl(person?.picture);
}

type IgUserProfile = {
  name: string | null;
  username: string | null;
  avatarUrl: string | null;
};

async function fetchInstagramUserProfile(
  account: DmAccount,
  igsid: string,
): Promise<IgUserProfile | null> {
  if (!igsid) return null;
  const id = encodeURIComponent(igsid);
  const token = encodeURIComponent(account.accessToken);
  // Instagram Conversations participants often omit name/avatar; User Profile
  // API can return name, username, and profile_pic for the Instagram-scoped id.
  const hosts = [
    "https://graph.instagram.com/v21.0",
    "https://graph.facebook.com/v21.0",
  ];
  for (const host of hosts) {
    const url = `${host}/${id}?fields=name,username,profile_pic&access_token=${token}`;
    try {
      const { ok, data } = await jsonGet(url);
      if (!ok || !data || typeof data !== "object") continue;
      const row = data as {
        name?: unknown;
        username?: unknown;
        profile_pic?: unknown;
      };
      const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : null;
      const username =
        typeof row.username === "string" && row.username.trim()
          ? row.username.trim()
          : null;
      const avatarUrl = instagramProfilePicUrl(data);
      if (name || username || avatarUrl) {
        return { name, username, avatarUrl };
      }
    } catch {
      // Profile lookup is cosmetic; never fail the DM payload.
    }
  }
  return null;
}

function applyIgProfile(
  thread: InboxDmThread,
  profile: IgUserProfile | null,
): InboxDmThread {
  if (!profile) return thread;
  const nextName =
    profile.name ??
    (thread.peerName === "Unknown" || thread.peerName === thread.peerHandle
      ? profile.username
      : null) ??
    thread.peerName;
  return {
    ...thread,
    peerName: nextName,
    peerHandle: profile.username ?? thread.peerHandle,
    peerAvatarUrl: profile.avatarUrl ?? thread.peerAvatarUrl,
  };
}

async function fillInstagramProfiles(
  ids: string[],
  account: DmAccount,
  into: Map<string, IgUserProfile>,
): Promise<void> {
  const missing = [...new Set(ids)].filter(
    (id) =>
      !into.has(id) &&
      !isInboxSelfActor(
        { id },
        account.platformUserId,
        account.platformUsername,
      ),
  );
  await mapPool(missing.slice(0, 8), 2, async (id) => {
    try {
      const profile = await fetchInstagramUserProfile(account, id);
      if (profile) into.set(id, profile);
    } catch {
      // Ignore per-peer profile failures.
    }
  });
}

function graphErr(message: string, missingScopes?: string[]): DmListFetchResult {
  return {
    threads: [],
    status: missingScopes?.length ? "scope_missing" : "error",
    error: message,
    missingScopes,
  };
}

function graphMsg(
  message: string,
  missingScopes?: string[],
): DmThreadFetchResult {
  return {
    messages: [],
    status: missingScopes?.length ? "scope_missing" : "error",
    error: message,
    missingScopes,
  };
}

function graphPeople(raw: unknown): GraphPerson[] {
  if (Array.isArray(raw)) return raw as GraphPerson[];
  if (raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)) {
    return (raw as { data: GraphPerson[] }).data;
  }
  return [];
}

/** Messages per conversation page. One page is one platform call. */
export const DM_THREAD_PAGE_SIZE = 50;

function snippetOf(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

export async function fetchAccountDms(
  account: DmAccount,
  since: Date,
  until: Date,
): Promise<DmListFetchResult> {
  switch (account.platform) {
    case "instagram":
      return fetchInstagramList(account, since, until);
    case "twitter_x":
      return fetchTwitterList(account, since, until);
    case "bluesky":
      return fetchBlueskyList(account, since, until);
    case "tiktok":
      return fetchTikTokList(account, since, until);
    default:
      return { threads: [], status: "unsupported" };
  }
}

/**
 * One page of a DM conversation, newest page first. Pass the previous page's
 * `nextCursor` to walk back in time. Loading a conversation used to walk its
 * entire history (up to 5 X pages, 8 Bluesky pages, 10 TikTok pages plus a
 * media call per message) on every open, which is what exhausted per-user
 * platform quotas within a few clicks.
 */
export async function fetchDmMessages(
  account: DmAccount,
  conversationId: string,
  peerId: string,
  cursor?: string | null,
): Promise<DmThreadFetchResult> {
  const pageCursor = cursor?.trim() ? cursor.trim() : null;
  switch (account.platform) {
    case "instagram":
      return fetchInstagramThread(account, conversationId, pageCursor);
    case "twitter_x":
      return fetchTwitterThread(account, conversationId, peerId, pageCursor);
    case "bluesky":
      return fetchBlueskyThread(account, conversationId, pageCursor);
    case "tiktok":
      return fetchTikTokThread(account, conversationId, pageCursor);
    default:
      return { messages: [], status: "unsupported" };
  }
}

/** Graph error body → missing messaging permission (code 10 / 200-299), not "#100" or any "messaging" text. */
export function isMessagingPermissionError(data: unknown): boolean {
  return isGraphPermissionError(
    graphApiError(data, "Messaging failed"),
    /manage_messages/i,
  );
}

type GraphPage = {
  data?: Array<Record<string, unknown>>;
  paging?: { next?: string };
};

async function restOfGraphPages(
  first: GraphPage,
  since: Date,
  timeField: string,
  cap = 8,
): Promise<Array<Record<string, unknown>>> {
  const out = [...(first.data ?? [])];
  let next = first.paging?.next ?? null;
  const sinceMs = since.getTime();
  for (let page = 1; next && page < cap; page++) {
    const oldest = out.length
      ? Date.parse(String(out[out.length - 1]?.[timeField] ?? ""))
      : 0;
    if (oldest && oldest < sinceMs) break;
    const pageRes = await jsonGet(next);
    // A throttled page must cool the read down, not cache a shorter list.
    throwIfPlatformRateLimited("instagram", pageRes, { graph: true });
    if (!pageRes.ok) break;
    const body = pageRes.data as GraphPage;
    out.push(...(body.data ?? []));
    next = body.paging?.next ?? null;
  }
  return out;
}

async function fetchInstagramList(
  account: DmAccount,
  since: Date,
  until: Date,
): Promise<DmListFetchResult> {
  const id = encodeURIComponent(account.platformUserId);
  const fields =
    `id,updated_time,participants{id,username,name},messages.limit(1){message,created_time,from,${GRAPH_MSG_ATTACHMENT_FIELDS}}`;
  const url = `https://graph.instagram.com/v21.0/${id}/conversations?platform=instagram&fields=${encodeURIComponent(fields)}&limit=50&access_token=${encodeURIComponent(account.accessToken)}`;
  const listRes = await jsonGet(url);
  throwIfPlatformRateLimited("instagram", listRes, { graph: true });
  const { ok, data } = listRes;
  if (!ok) {
    const msg =
      (data as { error?: { message?: string } })?.error?.message ??
      "Instagram DMs failed";
    return graphErr(
      msg,
      isMessagingPermissionError(data)
        ? ["instagram_business_manage_messages"]
        : undefined,
    );
  }
  const rows = await restOfGraphPages(data as GraphPage, since, "updated_time");
  const threads: InboxDmThread[] = [];
  const profiles = new Map<string, IgUserProfile>();
  const pendingPeople: GraphPerson[][] = [];
  const pendingLast: Array<GraphPerson | undefined> = [];
  const pendingMeta: Array<{
    conversationId: string;
    updated: string | null;
    snippet: string;
  }> = [];
  for (const row of rows) {
    const updated =
      typeof row.updated_time === "string" ? row.updated_time : null;
    if (!inDateWindow(updated, since, until, { keepUndated: false })) continue;
    const last = (
      row.messages as
        | { data?: Array<{ message?: string; from?: GraphPerson }> }
        | undefined
    )?.data?.[0];
    const people = graphPeople(row.participants);
    pendingPeople.push(people);
    pendingLast.push(last?.from);
    pendingMeta.push({
      conversationId: String(row.id ?? ""),
      updated,
      snippet: snippetOf(last?.message),
    });
  }
  try {
    await fillInstagramProfiles(
      pendingPeople.flatMap((people) => people.flatMap((p) => (p.id ? [p.id] : []))),
      account,
      profiles,
    );
  } catch {
    // Profile lookup is used to identify our IGSID; continue without it.
  }
  for (let i = 0; i < pendingPeople.length; i++) {
    const people = pendingPeople[i] ?? [];
    const meta = pendingMeta[i];
    if (!meta) continue;
    const peer = instagramDmPeer(
      people,
      account.platformUserId,
      account.platformUsername,
      pendingLast[i],
      profiles,
    );
    threads.push(
      applyIgProfile(
        threadMeta(account, {
          conversationId: meta.conversationId,
          peerId: peer.id,
          peerName: peer.name,
          peerHandle: peer.handle,
          peerAvatarUrl: peer.avatarUrl,
          lastMessageAt: meta.updated,
          snippet: meta.snippet,
          canReply: Boolean(peer.id),
        }),
        peer.id ? profiles.get(peer.id) ?? null : null,
      ),
    );
  }
  return { threads, status: "ok" };
}

function graphMessagesToInbox(
  rows: Array<Record<string, unknown>>,
  account: DmAccount,
  profilesById: Map<string, IgUserProfile>,
  selfIgsid?: string | null,
): InboxDmMessage[] {
  const out: InboxDmMessage[] = [];
  for (const row of rows) {
    const from = row.from as GraphPerson | undefined;
    // IG Messaging `from.id` often ≠ connected_accounts.platformUserId (/me id).
    const isOwn = isInboxSelfActor(
      from,
      account.platformUserId,
      account.platformUsername,
      selfIgsid,
    );
    const authorId = from?.id ? String(from.id) : null;
    const media = withMediaFallback(
      String(row.message ?? ""),
      parseGraphAttachments(row.attachments),
    );
    const profile = from?.id ? profilesById.get(from.id) : undefined;
    out.push({
      id: String(row.id ?? ""),
      text: media.text,
      createdAt:
        typeof row.created_time === "string" ? row.created_time : null,
      isOwn,
      authorId,
      authorName: isOwn
        ? "You"
        : (profile?.name ?? from?.name ?? from?.username ?? profile?.username ?? "Unknown"),
      authorHandle: isOwn
        ? null
        : (profile?.username ?? from?.username ?? from?.id ?? null),
      authorAvatarUrl: isOwn
        ? account.profileImageUrl ?? null
        : profile?.avatarUrl ?? personAvatar(from),
      attachment: media.attachment,
    });
  }
  out.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  return out;
}

function participantProfiles(participants: GraphPerson[]): Map<string, IgUserProfile> {
  const map = new Map<string, IgUserProfile>();
  for (const p of participants) {
    if (!p.id) continue;
    map.set(p.id, {
      name: p.name?.trim() || null,
      username: p.username?.trim() || null,
      avatarUrl: personAvatar(p),
    });
  }
  return map;
}

/** Graph `paging.cursors.after` when another (older) page exists. */
function graphAfterCursor(page: unknown): string | null {
  const paging = (page as { paging?: { next?: unknown; cursors?: { after?: unknown } } })
    ?.paging;
  if (!paging?.next) return null;
  const after = paging.cursors?.after;
  return typeof after === "string" && after ? after : null;
}

async function fetchInstagramThread(
  account: DmAccount,
  conversationId: string,
  cursor: string | null,
): Promise<DmThreadFetchResult> {
  const token = encodeURIComponent(account.accessToken);
  const id = encodeURIComponent(conversationId);
  const url = `https://graph.instagram.com/v21.0/${id}?fields=id,updated_time,participants{id,username,name}&access_token=${token}`;
  const convoRes = await jsonGet(url);
  throwIfPlatformRateLimited("instagram", convoRes, { graph: true });
  const { ok, data } = convoRes;
  if (!ok) {
    const msg =
      (data as { error?: { message?: string } })?.error?.message ??
      "Instagram thread failed";
    return graphMsg(
      msg,
      isMessagingPermissionError(data)
        ? ["instagram_business_manage_messages"]
        : undefined,
    );
  }
  const row = data as Record<string, unknown>;
  const participants = graphPeople(row.participants);
  const profiles = participantProfiles(participants);
  try {
    await fillInstagramProfiles(
      participants.flatMap((p) => (p.id ? [p.id] : [])),
      account,
      profiles,
    );
  } catch {
    // Profile enrichment is cosmetic.
  }
  // Graph returns newest first; `after` walks back to older messages. The
  // cursor goes in a query param - never hand the client a `paging.next` URL,
  // it embeds the access token.
  const msgUrl = `https://graph.instagram.com/v21.0/${id}/messages?fields=id,created_time,from{id,username,name},message,${GRAPH_MSG_ATTACHMENT_FIELDS}&limit=${DM_THREAD_PAGE_SIZE}${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}&access_token=${token}`;
  const msgRes = await jsonGet(msgUrl);
  throwIfPlatformRateLimited("instagram", msgRes, { graph: true });
  if (!msgRes.ok) {
    const msg =
      (msgRes.data as { error?: { message?: string } })?.error?.message ??
      "Instagram thread failed";
    return graphMsg(
      msg,
      isMessagingPermissionError(msgRes.data)
        ? ["instagram_business_manage_messages"]
        : undefined,
    );
  }
  const msgs = (msgRes.data as GraphPage).data ?? [];
  const nextCursor = graphAfterCursor(msgRes.data);
  const messageFrom = msgs.map((row) => row.from as GraphPerson | undefined);
  const selfIgsid = instagramSelfIgsid(
    participants,
    account.platformUserId,
    account.platformUsername,
    profiles,
    messageFrom.filter((p): p is GraphPerson => Boolean(p?.id)),
  );
  const messages = graphMessagesToInbox(msgs, account, profiles, selfIgsid);
  const inbound = [...messages].reverse().find((m) => !m.isOwn);
  const last = messages[messages.length - 1];
  const lastFrom = inbound
    ? {
        id: inbound.authorId,
        name: inbound.authorName,
        username: inbound.authorHandle,
      }
    : last
      ? {
          id: last.authorId,
          name: last.authorName,
          username: last.isOwn
            ? account.platformUsername
            : last.authorHandle,
        }
      : null;
  const peer = instagramDmPeer(
    participants,
    account.platformUserId,
    account.platformUsername,
    lastFrom,
    profiles,
  );
  const peerProfile = peer.id ? profiles.get(peer.id) : undefined;
  const baseThread = threadMeta(account, {
    conversationId,
    peerId: peer.id,
    peerName: peer.name,
    peerHandle: peer.handle,
    peerAvatarUrl: peer.avatarUrl,
    lastMessageAt:
      last?.createdAt ??
      (typeof row.updated_time === "string" ? row.updated_time : null),
    snippet: snippetOf(
      last?.text || (last?.attachment ? `[${last.attachment.type}]` : ""),
    ),
    canReply: Boolean(peer.id) && instagramDmWithinReplyWindow(messages),
  });
  return {
    messages,
    status: "ok",
    thread: applyIgProfile(baseThread, peerProfile ?? null),
    nextCursor,
  };
}

type XDmEvent = {
  id?: string;
  text?: string;
  event_type?: string;
  dm_conversation_id?: string;
  created_at?: string;
  sender_id?: string;
  participant_ids?: string[];
  attachments?: Array<{ media_keys?: string[] }>;
};

type XUser = {
  id: string;
  name?: string;
  username?: string;
  profile_image_url?: string;
};

type XMedia = XMediaLike;

function xMediaAttachment(
  ev: XDmEvent,
  mediaByKey: Map<string, XMedia>,
): InboxAttachment | null {
  const key = ev.attachments?.[0]?.media_keys?.[0];
  if (!key) return null;
  return xMediaToAttachment(mediaByKey.get(key));
}

function xAvatarUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  // Prefer larger profile images in the inbox UI.
  return url.replace(/_normal(\.\w+)$/, "_bigger$1");
}

/**
 * 1:1 X DM conversation ids are `{smallerId}-{largerId}` (both numeric).
 * Outbound-only threads often omit usable participant expansions, so this is
 * the reliable way to recover the peer id.
 */
export function peerIdFromXConversation(
  conversationId: string,
  selfId: string,
): string {
  const parts = conversationId.split("-");
  if (parts.length !== 2) return "";
  const [a, b] = parts;
  if (!a || !b || !/^\d+$/.test(a) || !/^\d+$/.test(b)) return "";
  if (a === selfId) return b;
  if (b === selfId) return a;
  return "";
}

function xPeerIdsFromEvents(
  events: XDmEvent[],
  selfId: string,
  conversationId?: string,
): string[] {
  const ids = new Set<string>();
  for (const ev of events) {
    for (const pid of ev.participant_ids ?? []) {
      if (pid && pid !== selfId) ids.add(pid);
    }
    if (ev.sender_id && ev.sender_id !== selfId) ids.add(ev.sender_id);
  }
  if (conversationId) {
    const fromConvo = peerIdFromXConversation(conversationId, selfId);
    if (fromConvo) ids.add(fromConvo);
  }
  return [...ids];
}

const X_DM_LIST_PAGE_CAP = 2;

const X_USER_CACHE_PREFIX = "x:user:profile:";
const X_USER_CACHE_TTL_SEC = 24 * 60 * 60;
const xUserMem = new Map<string, { exp: number; user: XUser }>();

async function readCachedXUser(id: string): Promise<XUser | null> {
  const mem = xUserMem.get(id);
  if (mem && mem.exp > Date.now()) return mem.user;
  if (!redis) return null;
  const raw = await withRedisTimeout(
    `x-user get ${id}`,
    async () => redis!.get<XUser>(`${X_USER_CACHE_PREFIX}${id}`),
    null,
  );
  if (!raw || typeof raw !== "object" || !raw.id) return null;
  xUserMem.set(id, { exp: Date.now() + X_USER_CACHE_TTL_SEC * 1000, user: raw });
  return raw;
}

async function writeCachedXUser(user: XUser): Promise<void> {
  xUserMem.set(user.id, {
    exp: Date.now() + X_USER_CACHE_TTL_SEC * 1000,
    user,
  });
  if (!redis) return;
  await withRedisTimeout(
    `x-user set ${user.id}`,
    async () => {
      await redis!.set(`${X_USER_CACHE_PREFIX}${user.id}`, user, {
        ex: X_USER_CACHE_TTL_SEC,
      });
    },
    undefined,
  );
}

/** Fill `users` for missing ids via Redis cache, then one batched users lookup. */
async function fillTwitterUsers(
  client: TwitterApi,
  users: Map<string, XUser>,
  ids: string[],
): Promise<void> {
  const missing: string[] = [];
  for (const id of [...new Set(ids)].filter(Boolean)) {
    if (users.has(id)) continue;
    const cached = await readCachedXUser(id);
    if (cached) {
      users.set(cached.id, cached);
      continue;
    }
    missing.push(id);
  }
  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    if (!chunk.length) continue;
    try {
      const looked = await client.v2.users(chunk, {
        "user.fields": ["name", "username", "profile_image_url"],
      });
      const rows = Array.isArray(looked.data)
        ? looked.data
        : looked.data
          ? [looked.data]
          : [];
      for (const row of rows as XUser[]) {
        if (!row?.id) continue;
        users.set(row.id, row);
        await writeCachedXUser(row);
      }
    } catch {
      // Profile hydration is best-effort; keep placeholders over failing the list.
    }
  }
}

async function resolveTwitterPeer(
  client: TwitterApi,
  users: Map<string, XUser>,
  peerId: string,
  events: XDmEvent[],
  selfId: string,
  conversationId?: string,
): Promise<{ peerId: string; peer: XUser | undefined }> {
  // Prefer ids derived from conversation/events — client peerId can be stale.
  const fromEvents = xPeerIdsFromEvents(events, selfId, conversationId);
  const candidates = [
    ...fromEvents,
    ...(peerId && peerId !== selfId ? [peerId] : []),
  ];
  const unique = [...new Set(candidates.filter(Boolean))];
  if (unique.length) {
    await fillTwitterUsers(client, users, unique);
  }
  const resolvedId =
    unique.find((id) => users.has(id)) ?? unique[0] ?? "";
  return {
    peerId: resolvedId,
    peer: resolvedId ? users.get(resolvedId) : undefined,
  };
}

function twitterClient(account: DmAccount): TwitterApi | null {
  const appKey = env.TWITTER_CONSUMER_KEY;
  const appSecret = env.TWITTER_CONSUMER_SECRET;
  if (!appKey || !appSecret || !account.accessSecret) return null;
  return new TwitterApi({
    appKey,
    appSecret,
    accessToken: account.accessToken,
    accessSecret: account.accessSecret,
  });
}

function isTwitterDmDenied(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /403|401|forbidden|not permitted|direct message/i.test(msg);
}

async function fetchTwitterList(
  account: DmAccount,
  since: Date,
  until: Date,
): Promise<DmListFetchResult> {
  const client = twitterClient(account);
  if (!client) {
    return graphErr("X credentials incomplete. Reconnect the account.");
  }
  try {
    const events: XDmEvent[] = [];
    const users = new Map<string, XUser>();
    const mediaByKey = new Map<string, XMedia>();
    let paginationToken: string | undefined;
    // Cap pages - X meters dm_events per user in 15-minute windows. The list
    // is cached on a fixed lookback (shared with reply verification), so this
    // walk runs at most once per cache TTL whatever range the user picks.
    for (let page = 0; page < X_DM_LIST_PAGE_CAP; page++) {
      const raw = (await client.v2.get("dm_events", {
        max_results: 100,
        event_types: "MessageCreate",
        "dm_event.fields":
          "id,text,event_type,dm_conversation_id,created_at,sender_id,participant_ids,attachments",
        expansions: "sender_id,participant_ids,attachments.media_keys",
        "user.fields": "name,username,profile_image_url",
        "media.fields": "url,preview_image_url,type,variants",
        ...(paginationToken ? { pagination_token: paginationToken } : {}),
      })) as {
        data?: XDmEvent[];
        includes?: { users?: XUser[]; media?: XMedia[] };
        meta?: { next_token?: string };
      };
      const pageEvents = (raw.data ?? []).filter(
        (e) => e.event_type === "MessageCreate" || !e.event_type,
      );
      events.push(...pageEvents);
      for (const u of raw.includes?.users ?? []) users.set(u.id, u);
      for (const m of raw.includes?.media ?? []) {
        if (m.media_key) mediaByKey.set(m.media_key, m);
      }
      const oldest = pageEvents.reduce((min, ev) => {
        const t = Date.parse(ev.created_at ?? "");
        return Number.isFinite(t) && t < min ? t : min;
      }, Number.POSITIVE_INFINITY);
      paginationToken = raw.meta?.next_token;
      if (!paginationToken) break;
      if (Number.isFinite(oldest) && oldest < since.getTime()) break;
    }
    const byConvo = new Map<string, XDmEvent[]>();
    for (const ev of events) {
      const cid = ev.dm_conversation_id;
      if (!cid) continue;
      const list = byConvo.get(cid) ?? [];
      list.push(ev);
      byConvo.set(cid, list);
    }

    const peerIds: string[] = [];
    const convoPeers = new Map<string, string>();
    for (const [conversationId, list] of byConvo) {
      const ids = xPeerIdsFromEvents(list, account.platformUserId, conversationId);
      const peerId = ids[0] ?? "";
      convoPeers.set(conversationId, peerId);
      if (peerId) peerIds.push(peerId);
    }
    await fillTwitterUsers(client, users, peerIds);

    const threads: InboxDmThread[] = [];
    for (const [conversationId, list] of byConvo) {
      list.sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
      const last = list[list.length - 1];
      if (!inDateWindow(last?.created_at ?? null, since, until, { keepUndated: false })) continue;
      const peerId = convoPeers.get(conversationId) ?? "";
      const peer = peerId ? users.get(peerId) : undefined;
      const attachment = last ? xMediaAttachment(last, mediaByKey) : null;
      threads.push(
        threadMeta(account, {
          conversationId,
          peerId,
          peerName: peer?.name ?? peer?.username ?? "X user",
          peerHandle: peer?.username ?? null,
          peerAvatarUrl: xAvatarUrl(peer?.profile_image_url),
          lastMessageAt: last?.created_at ?? null,
          snippet: snippetOf(last?.text || (attachment ? `[${attachment.type}]` : "")),
          canReply: Boolean(conversationId),
        }),
      );
    }
    threads.sort((a, b) =>
      (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""),
    );
    return { threads, status: "ok" };
  } catch (e) {
    rethrowIfRateLimited(e);
    const msg = e instanceof Error ? e.message : "X DMs failed";
    return graphErr(
      msg,
      isTwitterDmDenied(e) ? ["Direct Messages Read and Write"] : undefined,
    );
  }
}

async function fetchTwitterThread(
  account: DmAccount,
  conversationId: string,
  peerId: string,
  cursor: string | null,
): Promise<DmThreadFetchResult> {
  const client = twitterClient(account);
  if (!client) {
    return graphMsg("X credentials incomplete. Reconnect the account.");
  }
  try {
    const users = new Map<string, XUser>();
    const mediaByKey = new Map<string, XMedia>();
    const raw = (await client.v2.get(
      `dm_conversations/${encodeURIComponent(conversationId)}/dm_events`,
      {
        max_results: DM_THREAD_PAGE_SIZE,
        event_types: "MessageCreate",
        "dm_event.fields":
          "id,text,event_type,dm_conversation_id,created_at,sender_id,participant_ids,attachments",
        expansions: "sender_id,participant_ids,attachments.media_keys",
        "user.fields": "name,username,profile_image_url",
        "media.fields": "url,preview_image_url,type,variants",
        ...(cursor ? { pagination_token: cursor } : {}),
      },
    )) as {
      data?: XDmEvent[];
      includes?: { users?: XUser[]; media?: XMedia[] };
      meta?: { next_token?: string };
    };
    const events = (raw.data ?? []).filter(
      (e) => e.event_type === "MessageCreate" || !e.event_type,
    );
    for (const u of raw.includes?.users ?? []) users.set(u.id, u);
    for (const m of raw.includes?.media ?? []) {
      if (m.media_key) mediaByKey.set(m.media_key, m);
    }
    const nextCursor = raw.meta?.next_token ?? null;
    const unique = new Map<string, XDmEvent>();
    for (const ev of events) {
      if (ev.id) unique.set(ev.id, ev);
    }
    const sorted = [...unique.values()].sort((a, b) =>
      (a.created_at ?? "").localeCompare(b.created_at ?? ""),
    );
    const { peerId: resolvedPeerId, peer } = await resolveTwitterPeer(
      client,
      users,
      peerId,
      sorted,
      account.platformUserId,
      conversationId,
    );
    const messages: InboxDmMessage[] = sorted.map((ev) => {
      const isOwn = ev.sender_id === account.platformUserId;
      const user = ev.sender_id ? users.get(ev.sender_id) : undefined;
      const media = withMediaFallback(
        ev.text ?? "",
        xMediaAttachment(ev, mediaByKey),
      );
      return {
        id: String(ev.id ?? ""),
        text: media.text,
        createdAt: ev.created_at ?? null,
        isOwn,
        authorName: isOwn ? "You" : (user?.name ?? user?.username ?? "X user"),
        authorHandle: user?.username ?? null,
        authorAvatarUrl: isOwn
          ? account.profileImageUrl ?? null
          : xAvatarUrl(user?.profile_image_url),
        attachment: media.attachment,
      };
    });
    const last = messages[messages.length - 1];
    return {
      messages,
      status: "ok",
      thread: threadMeta(account, {
        conversationId,
        peerId: resolvedPeerId,
        peerName: peer?.name ?? peer?.username ?? "X user",
        peerHandle: peer?.username ?? null,
        peerAvatarUrl: xAvatarUrl(peer?.profile_image_url),
        lastMessageAt: last?.createdAt ?? null,
        snippet: snippetOf(
          last?.text || (last?.attachment ? `[${last.attachment.type}]` : ""),
        ),
        canReply: Boolean(conversationId),
      }),
      nextCursor,
    };
  } catch (e) {
    rethrowIfRateLimited(e);
    const msg = e instanceof Error ? e.message : "X thread failed";
    return graphMsg(
      msg,
      isTwitterDmDenied(e) ? ["Direct Messages Read and Write"] : undefined,
    );
  }
}

const BSKY_CHAT_PROXY = "did:web:api.bsky.chat#bsky_chat";

async function blueskyChat(
  jwt: string,
  nsid: string,
  opts?: { method?: "GET" | "POST"; params?: Record<string, string>; body?: unknown },
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const url = new URL(`https://api.bsky.chat/xrpc/${nsid}`);
  if (opts?.params) {
    for (const [k, v] of Object.entries(opts.params)) url.searchParams.set(k, v);
  }
  const res = await fetch(url, {
    method: opts?.method ?? "GET",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Atproto-Proxy": BSKY_CHAT_PROXY,
      ...(opts?.body ? { "Content-Type": "application/json" } : {}),
    },
    body: opts?.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(12_000),
  });
  const data = await res.json().catch(() => ({}));
  throwIfPlatformRateLimited("bluesky", {
    status: res.status,
    headers: res.headers,
  });
  return { ok: res.ok, status: res.status, data };
}

async function blueskyChatAuthed(
  account: DmAccount,
  handle: string,
  nsid: string,
  opts?: { method?: "GET" | "POST"; params?: Record<string, string>; body?: unknown },
): Promise<{
  ok: boolean;
  data: unknown;
  session: { accessJwt: string; did: string } | null;
}> {
  let session = await blueskySession(account.id, handle, account.accessSecret!);
  if (!session) return { ok: false, data: { message: "Bluesky login failed. Reconnect the account." }, session: null };
  let result = await blueskyChat(session.accessJwt, nsid, opts);
  if (result.status === 401) {
    session = await blueskySessionAfter401(account.id, handle, account.accessSecret!);
    if (!session) return { ok: false, data: { message: "Bluesky login failed. Reconnect the account." }, session: null };
    result = await blueskyChat(session.accessJwt, nsid, opts);
  }
  return { ok: result.ok, data: result.data, session };
}

type BskyMember = {
  did?: string;
  handle?: string;
  displayName?: string;
  avatar?: string;
};
type BskyConvo = {
  id?: string;
  members?: BskyMember[];
  lastMessage?: { text?: string; sentAt?: string; sender?: { did?: string } };
};

function bskyPeer(members: BskyMember[] | undefined, selfDid: string): BskyMember {
  const others = (members ?? []).filter((m) => m.did && m.did !== selfDid);
  return others[0] ?? {};
}

/** Bluesky's answer when the app password lacks DM access ("Bad token scope"). */
function isBlueskyChatScopeError(data: unknown, message: string): boolean {
  const code = (data as { error?: unknown } | null)?.error;
  return (
    code === "BadTokenScope" ||
    code === "InvalidToken" ||
    /bad token scope/i.test(message)
  );
}

async function fetchBlueskyList(
  account: DmAccount,
  since: Date,
  until: Date,
): Promise<DmListFetchResult> {
  const handle = account.platformUsername;
  if (!handle || !account.accessSecret) {
    return graphErr("Bluesky credentials incomplete. Reconnect the account.");
  }
  const convos: BskyConvo[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let session: { accessJwt: string; did: string } | null = null;
  for (let page = 0; page < 3; page++) {
    const { ok, data, session: nextSession } = await blueskyChatAuthed(
      account,
      handle,
      "chat.bsky.convo.listConvos",
      {
        params: {
          limit: "50",
          ...(cursor ? { cursor } : {}),
        },
      },
    );
    session = nextSession;
    if (!session) {
      return graphErr("Bluesky login failed. Reconnect the account.");
    }
    if (!ok) {
      if (convos.length) break;
      const msg =
        (data as { message?: string })?.message ?? "Bluesky chat failed";
      if (isBlueskyChatScopeError(data, msg)) {
        // The app password was made without "Allow access to your direct
        // messages". Retrying cannot fix that; reconnecting with a new one can.
        return graphErr(
          "This Bluesky app password can't read DMs. Reconnect with an app password that allows direct messages.",
          ["chat.bsky"],
        );
      }
      return graphErr(msg);
    }
    const pageConvos = (data as { convos?: BskyConvo[] }).convos ?? [];
    for (const c of pageConvos) {
      if (!c.id || seen.has(c.id)) continue;
      seen.add(c.id);
      convos.push(c);
    }
    const oldest = pageConvos.reduce((min, c) => {
      const t = Date.parse(c.lastMessage?.sentAt ?? "");
      return Number.isFinite(t) && t < min ? t : min;
    }, Number.POSITIVE_INFINITY);
    cursor =
      typeof (data as { cursor?: string }).cursor === "string"
        ? (data as { cursor: string }).cursor
        : undefined;
    if (!cursor) break;
    if (Number.isFinite(oldest) && oldest < since.getTime()) break;
  }
  if (!session) {
    return graphErr("Bluesky login failed. Reconnect the account.");
  }
  const threads: InboxDmThread[] = [];
  for (const convo of convos) {
    if (!convo.id) continue;
    const sentAt = convo.lastMessage?.sentAt ?? null;
    if (!inDateWindow(sentAt, since, until, { keepUndated: false })) continue;
    const peer = bskyPeer(convo.members, session.did);
    threads.push(
      threadMeta(account, {
        conversationId: convo.id,
        peerId: peer.did ?? "",
        peerName: peer.displayName ?? peer.handle ?? "Bluesky user",
        peerHandle: peer.handle ?? null,
        peerAvatarUrl: peer.avatar ?? null,
        lastMessageAt: sentAt,
        snippet: snippetOf(convo.lastMessage?.text),
        canReply: true,
      }),
    );
  }
  return { threads, status: "ok" };
}

type BskyChatMessage = {
  id?: string;
  text?: string;
  sentAt?: string;
  sender?: { did?: string };
};

async function fetchBlueskyThread(
  account: DmAccount,
  conversationId: string,
  cursor: string | null,
): Promise<DmThreadFetchResult> {
  const handle = account.platformUsername;
  if (!handle || !account.accessSecret) {
    return graphMsg("Bluesky credentials incomplete. Reconnect the account.");
  }
  // Older pages only need messages; peer identity comes from the first page.
  const [msgsPage, convoRes] = await Promise.all([
    blueskyChatAuthed(account, handle, "chat.bsky.convo.getMessages", {
      params: {
        convoId: conversationId,
        limit: String(DM_THREAD_PAGE_SIZE),
        ...(cursor ? { cursor } : {}),
      },
    }),
    cursor
      ? Promise.resolve(null)
      : blueskyChatAuthed(account, handle, "chat.bsky.convo.getConvo", {
          params: { convoId: conversationId },
        }),
  ]);
  const session = msgsPage.session ?? convoRes?.session ?? null;
  if (!session) {
    return graphMsg("Bluesky login failed. Reconnect the account.");
  }
  if (!msgsPage.ok) {
    const msg =
      (msgsPage.data as { message?: string })?.message ?? "Bluesky thread failed";
    return graphMsg(msg);
  }
  const pageData = msgsPage.data as { messages?: BskyChatMessage[]; cursor?: unknown };
  const seen = new Set<string>();
  const rows = (pageData.messages ?? []).filter((m) => {
    if (!m.id) return true;
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
  const nextCursor =
    typeof pageData.cursor === "string" && pageData.cursor ? pageData.cursor : null;
  const peer = bskyPeer(
    (convoRes?.data as { convo?: BskyConvo } | undefined)?.convo?.members,
    session.did,
  );
  const messages: InboxDmMessage[] = rows
    .map((m) => {
      const isOwn = m.sender?.did === session.did;
      return {
        id: String(m.id ?? ""),
        text: m.text ?? "",
        createdAt: m.sentAt ?? null,
        isOwn,
        authorName: isOwn
          ? "You"
          : (peer.displayName ?? peer.handle ?? "Bluesky user"),
        authorHandle: isOwn ? null : (peer.handle ?? null),
        authorAvatarUrl: isOwn
          ? account.profileImageUrl ?? null
          : peer.avatar ?? null,
      };
    })
    .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const last = messages[messages.length - 1];
  const peerName = peer.displayName ?? peer.handle ?? "Bluesky user";
  const hasIdentity = Boolean(peer.handle || peer.displayName || peer.avatar);
  return {
    messages,
    status: "ok",
    // Omit empty peer identity so the client keeps richer list-row data.
    thread: hasIdentity
      ? threadMeta(account, {
          conversationId,
          peerId: peer.did ?? "",
          peerName,
          peerHandle: peer.handle ?? null,
          peerAvatarUrl: peer.avatar ?? null,
          lastMessageAt: last?.createdAt ?? null,
          snippet: snippetOf(last?.text),
          canReply: true,
        })
      : undefined,
    nextCursor,
  };
}

const TIKTOK_DM_LIST_HYDRATE_CAP = 30;

type TtConversation = {
  conversation_id?: string;
  update_time?: number;
};

type TtParticipant = {
  role?: string;
  id?: string;
  display_name?: string;
  profile_image?: string;
};

type TtMessage = {
  message_id?: string;
  timestamp?: number;
  text?: { body?: string };
  image?: { media_id?: string };
  video?: { media_id?: string };
  from_user?: { role?: string; id?: string };
  sender?: string;
};

function unixToIso(ts: number | undefined | null): string | null {
  if (!ts || !Number.isFinite(ts)) return null;
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function ttPeer(participants: TtParticipant[] | undefined, selfId: string): TtParticipant {
  const others = (participants ?? []).filter(
    (p) => p.id && p.id !== selfId && p.role !== "BUSINESS_ACCOUNT",
  );
  return others[0] ?? (participants ?? []).find((p) => p.id && p.id !== selfId) ?? {};
}

function ttMessages(raw: unknown): TtMessage[] {
  if (!Array.isArray(raw)) return [];
  return [...(raw as TtMessage[])].sort(
    (a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0),
  );
}

function ttSnippet(last: TtMessage | undefined): string {
  return snippetOf(
    last?.text?.body || (last?.image ? "[image]" : last?.video ? "[video]" : ""),
  );
}

function ttBmFail(env: TikTokBmEnvelope, fallback: string): DmListFetchResult {
  return graphErr(tiktokBmErrorMessage(env, fallback));
}

function ttBmMsgFail(env: TikTokBmEnvelope, fallback: string): DmThreadFetchResult {
  return graphMsg(tiktokBmErrorMessage(env, fallback));
}

async function listTikTokConversations(
  account: DmAccount,
  conversationType: "SINGLE" | "STRANGER",
): Promise<{ ok: boolean; rows: TtConversation[]; error: TikTokBmEnvelope | null }> {
  const rows: TtConversation[] = [];
  let cursor: string | undefined;
  let lastEnv: TikTokBmEnvelope | null = null;
  for (let page = 0; page < 10; page++) {
    const query: Record<string, string> = {
      business_id: account.platformUserId,
      conversation_type: conversationType,
      limit: "100",
    };
    if (cursor) query.cursor = cursor;
    const listRes = await tiktokBmGet(
      account.accessToken,
      "/business/message/conversation/list/",
      query,
    );
    throwIfPlatformRateLimited("tiktok", listRes);
    const { ok, data } = listRes;
    lastEnv = data;
    if (!ok) {
      if (rows.length) return { ok: true, rows, error: data };
      return { ok: false, rows, error: data };
    }
    const inner = tiktokBmData(data);
    for (const c of tiktokBmConversations(inner)) {
      if (c.conversation_id) rows.push(c);
    }
    const next = tiktokBmCursor(inner);
    if (!next) break;
    cursor = next;
  }
  return { ok: true, rows, error: lastEnv };
}

async function fetchTikTokList(
  account: DmAccount,
  since: Date,
  until: Date,
): Promise<DmListFetchResult> {
  if (!account.platformUserId) {
    return graphErr("TikTok account id missing. Reconnect the account.");
  }
  const types = ["SINGLE", "STRANGER"] as const;
  const seen = new Set<string>();
  const rows: TtConversation[] = [];
  let lastErr: TikTokBmEnvelope | null = null;
  let anyOk = false;
  for (const conversationType of types) {
    const page = await listTikTokConversations(account, conversationType);
    if (!page.ok) {
      lastErr = page.error;
      continue;
    }
    anyOk = true;
    for (const c of page.rows) {
      if (!c.conversation_id || seen.has(c.conversation_id)) continue;
      seen.add(c.conversation_id);
      rows.push(c);
    }
  }
  if (
    tiktokBmListFailed({
      anyOk,
      lastErr: lastErr ? tiktokBmErrorMessage(lastErr, "TikTok DMs failed") : null,
      rowCount: rows.length,
    })
  ) {
    return ttBmFail(lastErr ?? {}, "TikTok DMs failed");
  }
  // Each row needs a content/list call for peer + snippet. Hydrate only the
  // most recent conversations so one list read stays a bounded number of calls.
  const inWindow = rows
    .filter((row) =>
      inDateWindow(unixToIso(row.update_time), since, until, { keepUndated: false }),
    )
    .sort((a, b) => (b.update_time ?? 0) - (a.update_time ?? 0))
    .slice(0, TIKTOK_DM_LIST_HYDRATE_CAP);
  const details = await mapPool(inWindow, 3, async (row) => {
    const cid = row.conversation_id!;
    const detail = await tiktokBmGet(
      account.accessToken,
      "/business/message/content/list/",
      {
        business_id: account.platformUserId,
        conversation_id: cid,
      },
    );
    const inner = detail.ok ? tiktokBmData(detail.data) : {};
    const participants = (inner.participants as TtParticipant[] | undefined) ?? [];
    const messages = ttMessages(inner.messages);
    const last = messages[messages.length - 1];
    const peer = ttPeer(participants, account.platformUserId);
    return threadMeta(account, {
      conversationId: cid,
      peerId: peer.id ?? "",
      peerName: peer.display_name ?? "TikTok user",
      peerHandle: null,
      peerAvatarUrl: peer.profile_image ?? null,
      lastMessageAt: unixToIso(row.update_time),
      snippet: ttSnippet(last),
      canReply: true,
    });
  });
  details.sort((a, b) =>
    (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""),
  );
  const lookbackClamped =
    until.getTime() - since.getTime() > 90 * 24 * 60 * 60 * 1000;
  return {
    threads: details,
    status: "ok",
    error: lookbackClamped
      ? "TikTok DMs only go back 90 days."
      : undefined,
  };
}

async function ttMediaUrl(
  account: DmAccount,
  conversationId: string,
  message: TtMessage,
): Promise<InboxAttachment | null> {
  const imageId = message.image?.media_id;
  const videoId = message.video?.media_id;
  const mediaId = imageId || videoId;
  if (!mediaId || !message.message_id) return null;
  const { ok, data } = await tiktokBmPost(
    account.accessToken,
    "/business/message/media/download/",
    {
      business_id: account.platformUserId,
      conversation_id: conversationId,
      message_id: message.message_id,
      media_id: mediaId,
      media_type: videoId ? "VIDEO" : "IMAGE",
    },
  );
  const url = tiktokBmData(data).download_url;
  if (!ok || typeof url !== "string" || !url) return null;
  return { type: videoId ? "video" : "image", url };
}

async function fetchTikTokThread(
  account: DmAccount,
  conversationId: string,
  cursor: string | null,
): Promise<DmThreadFetchResult> {
  const query: Record<string, string> = {
    business_id: account.platformUserId,
    conversation_id: conversationId,
  };
  if (cursor) query.cursor = cursor;
  const pageRes = await tiktokBmGet(
    account.accessToken,
    "/business/message/content/list/",
    query,
  );
  throwIfPlatformRateLimited("tiktok", pageRes);
  if (!pageRes.ok) {
    return ttBmMsgFail(pageRes.data, "TikTok conversation failed");
  }
  const inner = tiktokBmData(pageRes.data);
  const participants = (inner.participants as TtParticipant[] | undefined) ?? [];
  const seen = new Set<string>();
  const rows = ttMessages(inner.messages).filter((m) => {
    const id = m.message_id;
    if (!id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const nextCursor = tiktokBmCursor(inner);
  rows.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  const peer = ttPeer(participants, account.platformUserId);
  // Media URLs need one call each; only this page's media is resolved.
  const attachments = await mapPool(rows, 3, (m) =>
    ttMediaUrl(account, conversationId, m),
  );
  const messages: InboxDmMessage[] = rows.map((m, i) => {
    const isOwn = isTikTokBmOwnMessage(m, account.platformUserId);
    return {
      id: String(m.message_id ?? ""),
      text: m.text?.body ?? "",
      createdAt: unixToIso(m.timestamp),
      isOwn,
      authorName: isOwn ? "You" : (peer.display_name ?? "TikTok user"),
      authorHandle: null,
      authorAvatarUrl: isOwn
        ? account.profileImageUrl ?? null
        : peer.profile_image ?? null,
      attachment: attachments[i] ?? null,
    };
  });
  const last = messages[messages.length - 1];
  return {
    messages,
    status: "ok",
    thread: threadMeta(account, {
      conversationId,
      peerId: peer.id ?? "",
      peerName: peer.display_name ?? "TikTok user",
      peerHandle: null,
      peerAvatarUrl: peer.profile_image ?? null,
      lastMessageAt: last?.createdAt ?? null,
      snippet: snippetOf(last?.text || (last?.attachment ? `[${last.attachment.type}]` : "")),
      canReply: true,
    }),
    nextCursor,
  };
}
