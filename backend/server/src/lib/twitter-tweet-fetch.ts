/**
 * X/Twitter v2 create tweet via fetch + OAuth 1.0a.
 * CF Workers cannot use twitter-api-v2 (Node https.request / unenv).
 */
import { parseTwitterError } from "./twitter-errors.js";
import { twitterOAuthHeader } from "./twitter-oauth1.js";

const TWEETS_URL = "https://api.twitter.com/2/tweets";

export type CreateTwitterTweetPayload = {
  text: string;
  media?: { media_ids: string[] };
  reply?: { in_reply_to_tweet_id: string };
  made_with_ai?: boolean;
  paid_partnership?: boolean;
  reply_settings?: "following" | "mentionedUsers";
};

/**
 * `id` is missing when X answered 2xx but the body could not be read: the
 * tweet is live all the same, so this is not an error (callers that need the
 * id to go on, such as a thread, decide what to do).
 */
export type CreateTwitterTweetResult = {
  data: { id?: string; text?: string };
};

/**
 * Create a tweet (or reply) with OAuth 1.0a user context.
 * Worker-safe: uses fetch, not Node https.request.
 */
export async function createTwitterTweetFetch(
  payload: CreateTwitterTweetPayload,
  accessToken: string,
  accessSecret: string,
): Promise<CreateTwitterTweetResult> {
  const authHeader = twitterOAuthHeader({
    url: TWEETS_URL,
    method: "POST",
    accessToken,
    accessSecret,
  });

  const res = await fetch(TWEETS_URL, {
    method: "POST",
    headers: {
      ...authHeader,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(parseTwitterError(data, res.status));
  }

  // A 2xx means the tweet exists. Never throw from here on: the caller would
  // record a live tweet as failed, and a Retry would post it a second time.
  const tweet =
    data.data && typeof data.data === "object"
      ? (data.data as Record<string, unknown>)
      : {};
  const id = typeof tweet.id === "string" && tweet.id ? tweet.id : undefined;
  return {
    data: {
      id,
      text: typeof tweet.text === "string" ? tweet.text : undefined,
    },
  };
}
