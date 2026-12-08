import { getRouteSession } from "../lib/session.js";
import { db } from "../db/index.js";
import { verification, connectedAccounts } from "../db/schema.js";
import { withReconnectedAt } from "../lib/account-reconnect.js";
import { eq, and, isNull } from "drizzle-orm";
import { decryptToken, encryptToken } from "@social0/shared";
import { accountLimitMessage } from "../lib/connections.js";
import { checkAccountLimits, syncConnectedAccountsToLimit } from "../lib/plan-limits.js";
import { queueAgencyExtraAccountsSync } from "../lib/extra-accounts.js";
import { AppRequest } from "../lib/http/http.js";
import crypto from "crypto";
import { connectSelectSuccessUrl } from "../lib/app-url.js";
import { mirrorProfileImageToR2, resolveProfileImageUrl } from "../lib/mirror-profile-image.js";
import { FACEBOOK_INSTAGRAM_PAGE_SCOPES } from "../lib/facebook-oauth.js";

export async function igFbSelectGet(req: AppRequest) {
  const session = await getRouteSession();
  if (!session) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { requireWorkspacePermissionForUser } = await import(
    "../lib/workspace/session.js"
  );
  const ws = await requireWorkspacePermissionForUser(
    session.user.id,
    "manage_connections",
  );
  if (!ws.ok) {
    return Response.json({ error: ws.error }, { status: ws.statusCode });
  }
  const resourceUserId = ws.ctx.resourceUserId;

  const { searchParams } = new URL(req.url);
  const token = searchParams.get("token");

  if (!token) {
    return Response.json({ error: "Token required" }, { status: 400 });
  }

  const record = await db.query.verification.findFirst({
    where: eq(verification.id, token),
  });

  if (!record || record.identifier !== "instagram_facebook_pages") {
    return Response.json(
      { error: "Invalid or expired token" },
      { status: 400 },
    );
  }

  if (new Date(record.expiresAt) < new Date()) {
    return Response.json({ error: "Token expired" }, { status: 400 });
  }

  try {
    const payload = JSON.parse(decryptToken(record.value, token));
    if (payload.userId !== resourceUserId) {
      return Response.json({ error: "Unauthorized" }, { status: 403 });
    }

    const rawPages = Array.isArray(payload.pages) ? payload.pages : [];
    const pages = rawPages as Array<{
      pageId: string;
      pageName: string;
      instagramAccountId: string;
      instagramUsername: string | null;
      instagramProfilePictureUrl: string | null;
    }>;

    return Response.json({
      pages: pages.map((p) => ({
        pageId: p.pageId,
        pageName: p.pageName,
        instagramAccountId: p.instagramAccountId,
        instagramUsername: p.instagramUsername,
        instagramProfilePictureUrl: p.instagramProfilePictureUrl,
      })),
    });
  } catch {
    return Response.json({ error: "Invalid token data" }, { status: 400 });
  }
}

export async function igFbSelectPost(req: AppRequest) {
  const session = await getRouteSession();
  if (!session) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { requireWorkspacePermissionForUser } = await import(
    "../lib/workspace/session.js"
  );
  const ws = await requireWorkspacePermissionForUser(
    session.user.id,
    "manage_connections",
  );
  if (!ws.ok) {
    return Response.json({ error: ws.error }, { status: ws.statusCode });
  }
  const resourceUserId = ws.ctx.resourceUserId;

  let body: { token?: string; pageId?: string; returnTo?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { token, pageId, returnTo } = body;
  if (!token || !pageId) {
    return Response.json(
      { error: "token and pageId required" },
      { status: 400 },
    );
  }

  const redirectTo = connectSelectSuccessUrl("instagram", returnTo, req);

  const record = await db.query.verification.findFirst({
    where: eq(verification.id, token),
  });

  if (!record || record.identifier !== "instagram_facebook_pages") {
    return Response.json(
      { error: "Invalid or expired token" },
      { status: 400 },
    );
  }

  if (new Date(record.expiresAt) < new Date()) {
    return Response.json({ error: "Token expired" }, { status: 400 });
  }

  let payload: {
    userId: string;
    workspaceId?: string | null;
    pages: Array<{
      pageId: string;
      pageName: string;
      pageAccessToken: string;
      instagramAccountId: string;
      instagramUsername: string | null;
      instagramProfilePictureUrl: string | null;
    }>;
  };
  try {
    payload = JSON.parse(decryptToken(record.value, token));
  } catch {
    return Response.json({ error: "Invalid token data" }, { status: 400 });
  }

  if (payload.userId !== resourceUserId) {
    return Response.json({ error: "Unauthorized" }, { status: 403 });
  }

  const workspaceId =
    typeof payload.workspaceId === "string"
      ? payload.workspaceId
      : payload.workspaceId === null
        ? null
        : ws.ctx.workspaceId;

  const pageData = payload.pages.find((p) => p.pageId === pageId);
  if (!pageData) {
    return Response.json({ error: "Page not found" }, { status: 400 });
  }

  const existing = await db.query.connectedAccounts.findFirst({
    where: and(
      eq(connectedAccounts.userId, resourceUserId),
      eq(connectedAccounts.platform, "instagram"),
      eq(connectedAccounts.platformUserId, pageData.instagramAccountId),
      workspaceId
        ? eq(connectedAccounts.workspaceId, workspaceId)
        : isNull(connectedAccounts.workspaceId),
    ),
  });

  if (existing) {
    const profileImageUrl = resolveProfileImageUrl(
      await mirrorProfileImageToR2(pageData.instagramProfilePictureUrl, {
        userId: resourceUserId,
        accountId: existing.id,
        platform: "instagram",
      }),
      existing.profileImageUrl,
    );
    await db
      .update(connectedAccounts)
      .set({
        encryptedAccessToken: encryptToken(
          pageData.pageAccessToken,
          existing.id,
        ),
        encryptedRefreshToken: null,
        tokenExpiresAt: null,
        tokenStatus: "active",
        platformUsername:
          pageData.instagramUsername ?? existing.platformUsername,
        profileImageUrl,
        platformMetadata: withReconnectedAt({
          facebookPageId: pageData.pageId,
          instagramBusinessAccountId: pageData.instagramAccountId,
          connectionMethod: "facebook-page",
        }),
        // isActive stays as stored: the plan cap owns it
        // (syncConnectedAccountsToLimit), a reconnect does not grant it.
        scopes: FACEBOOK_INSTAGRAM_PAGE_SCOPES,
        updatedAt: new Date(),
      })
      .where(eq(connectedAccounts.id, existing.id));
  } else {
    const limitCheck = await checkAccountLimits(resourceUserId, "instagram");
    if (!limitCheck.allowed) {
      return Response.json(
        { error: "limit_reached", message: accountLimitMessage(limitCheck) },
        { status: 403 },
      );
    }
    const accountId = crypto.randomUUID();
    const profileImageUrl = await mirrorProfileImageToR2(
      pageData.instagramProfilePictureUrl,
      {
        userId: resourceUserId,
        accountId,
        platform: "instagram",
      },
    );
    await db.insert(connectedAccounts).values({
      id: accountId,
      userId: resourceUserId,
      workspaceId,
      platform: "instagram",
      platformUserId: pageData.instagramAccountId,
      platformUsername: pageData.instagramUsername,
      profileImageUrl,
      encryptedAccessToken: encryptToken(pageData.pageAccessToken, accountId),
      encryptedRefreshToken: null,
      tokenExpiresAt: null,
      tokenStatus: "active",
      isActive: true,
      scopes: FACEBOOK_INSTAGRAM_PAGE_SCOPES,
      platformMetadata: {
        facebookPageId: pageData.pageId,
        instagramBusinessAccountId: pageData.instagramAccountId,
        connectionMethod: "facebook-page",
      },
    });
    // Agency bills accounts above 59: update the add-on (never blocks).
    // Concurrent connects each pass the cap check before inserting: keep the oldest N active.
    await syncConnectedAccountsToLimit(resourceUserId).catch(() => {});
    queueAgencyExtraAccountsSync(resourceUserId, "connect");
  }

  await db.delete(verification).where(eq(verification.id, token));

  return Response.json({ redirectUrl: redirectTo });
}
