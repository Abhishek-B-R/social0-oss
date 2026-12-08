import { getRouteSession } from "../lib/session.js";
import { db } from "../db/index.js";
import { verification, connectedAccounts } from "../db/schema.js";
import { reconnectedAtPatch } from "../lib/account-reconnect.js";
import { eq, and, isNull } from "drizzle-orm";
import { decryptToken, encryptToken } from "@social0/shared";
import { checkAccountLimits, syncConnectedAccountsToLimit } from "../lib/plan-limits.js";
import { queueAgencyExtraAccountsSync } from "../lib/extra-accounts.js";
import { accountLimitMessage } from "../lib/connections.js";
import { logConnectBlocked } from "@social0/shared";
import { AppRequest } from "../lib/http/http.js";
import crypto from "crypto";
import { connectSelectSuccessUrl } from "../lib/app-url.js";
import { mirrorProfileImageToR2, resolveProfileImageUrl } from "../lib/mirror-profile-image.js";

type LinkedInPayload = {
  userId: string;
  accessToken: string;
  /** Present on new connects; older verification payloads may omit it. */
  refreshToken?: string | null;
  /** Seconds until access token expiry (LinkedIn typically ~60 days). */
  expiresIn?: number;
  personalProfile: {
    id: string;
    name: string;
    picture: string | null;
  };
  companyPages: Array<{ id: string; urn: string; name: string }>;
};

export async function liSelectGet(req: AppRequest) {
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

  if (!record || record.identifier !== "linkedin_accounts") {
    return Response.json({ error: "Invalid or expired token" }, { status: 400 });
  }

  if (new Date(record.expiresAt) < new Date()) {
    return Response.json({ error: "Token expired" }, { status: 400 });
  }

  try {
    const raw = decryptToken(record.value, token);
    const payload = JSON.parse(raw) as LinkedInPayload;
    if (payload.userId !== resourceUserId) {
      return Response.json({ error: "Unauthorized" }, { status: 403 });
    }

    return Response.json({
      personalProfile: {
        id: payload.personalProfile.id,
        name: payload.personalProfile.name,
        pictureUrl: payload.personalProfile.picture,
      },
      companyPages: payload.companyPages.map((p) => ({
        id: p.urn,
        urn: p.urn,
        name: p.name,
      })),
    });
  } catch {
    return Response.json({ error: "Invalid token data" }, { status: 400 });
  }
}

export async function liSelectPost(req: AppRequest) {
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

  let body: { token?: string; selectedIds?: string[]; returnTo?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { token, selectedIds, returnTo } = body;
  if (!token || !Array.isArray(selectedIds)) {
    return Response.json(
      { error: "token and selectedIds required" },
      { status: 400 },
    );
  }

  const redirectTo = connectSelectSuccessUrl("linkedin", returnTo, req);

  const record = await db.query.verification.findFirst({
    where: eq(verification.id, token),
  });

  if (!record || record.identifier !== "linkedin_accounts") {
    return Response.json({ error: "Invalid or expired token" }, { status: 400 });
  }

  if (new Date(record.expiresAt) < new Date()) {
    return Response.json({ error: "Token expired" }, { status: 400 });
  }

  let payload: LinkedInPayload & { workspaceId?: string | null };
  try {
    const raw = decryptToken(record.value, token);
    payload = JSON.parse(raw) as LinkedInPayload & {
      workspaceId?: string | null;
    };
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

  const accessToken = payload.accessToken;
  const refreshToken =
    typeof payload.refreshToken === "string" && payload.refreshToken
      ? payload.refreshToken
      : null;
  const expiresInSec =
    typeof payload.expiresIn === "number" && payload.expiresIn > 0
      ? payload.expiresIn
      : 60 * 24 * 60 * 60; // LinkedIn access tokens are typically 60 days
  const personalId = payload.personalProfile.id;
  const companyByUrn = new Map(payload.companyPages.map((p) => [p.urn, p]));

  type AccountToSave = {
    platformUserId: string;
    platformUsername: string | null;
    profileImageUrl: string | null;
    platformAccountType: "personal" | "company";
  };

  const toSave: AccountToSave[] = [];
  for (const id of new Set(selectedIds)) {
    if (id === personalId) {
      toSave.push({
        platformUserId: personalId,
        platformUsername: payload.personalProfile.name,
        profileImageUrl: payload.personalProfile.picture,
        platformAccountType: "personal",
      });
    } else if (companyByUrn.has(id)) {
      const org = companyByUrn.get(id)!;
      toSave.push({
        platformUserId: org.urn,
        platformUsername: org.name,
        profileImageUrl: null,
        platformAccountType: "company",
      });
    }
  }

  if (toSave.length === 0) {
    return Response.json({ redirectUrl: redirectTo });
  }

  const tokenExpiresAt = new Date(Date.now() + expiresInSec * 1000);

  // Look everything up first and check the plan once for all new accounts:
  // checking per account inside the write loop saved the first few and then
  // failed, leaving a half-connected pick behind a "limit reached" error.
  const planned = [];
  for (const acc of toSave) {
    const existing = await db.query.connectedAccounts.findFirst({
      where: and(
        eq(connectedAccounts.userId, resourceUserId),
        eq(connectedAccounts.platform, "linkedin"),
        eq(connectedAccounts.platformUserId, acc.platformUserId),
        workspaceId
          ? eq(connectedAccounts.workspaceId, workspaceId)
          : isNull(connectedAccounts.workspaceId),
      ),
    });
    planned.push({ acc, existing });
  }
  const newCount = planned.filter((p) => !p.existing).length;
  if (newCount > 0) {
    const limitCheck = await checkAccountLimits(resourceUserId, "linkedin");
    const slotsLeft = Math.max(0, limitCheck.limitTotal - limitCheck.currentTotal);
    if (!limitCheck.allowed || newCount > slotsLeft) {
      const message = accountLimitMessage(limitCheck, newCount);
      logConnectBlocked(
        resourceUserId,
        "linkedin",
        message,
        limitCheck.currentTotal,
        limitCheck.limitTotal,
      );
      return Response.json(
        { error: "limit_reached", message },
        { status: 403 },
      );
    }
  }

  for (const { acc, existing } of planned) {
    const accountId = existing?.id ?? crypto.randomUUID();
    const encryptedAccess = encryptToken(accessToken, accountId);
    // Keep prior refresh token if this select payload predates the fix.
    const encryptedRefresh = refreshToken
      ? encryptToken(refreshToken, accountId)
      : (existing?.encryptedRefreshToken ?? null);
    const profileImageUrl = resolveProfileImageUrl(
      await mirrorProfileImageToR2(acc.profileImageUrl, {
        userId: resourceUserId,
        accountId,
        platform: "linkedin",
      }),
      existing?.profileImageUrl,
    );

    if (existing) {
      await db
        .update(connectedAccounts)
        .set({
          encryptedAccessToken: encryptedAccess,
          encryptedRefreshToken: encryptedRefresh,
          tokenExpiresAt,
          tokenStatus: "active",
          platformUsername: acc.platformUsername,
          profileImageUrl,
          platformAccountType: acc.platformAccountType,
          // isActive stays as stored: the plan cap owns it
          // (syncConnectedAccountsToLimit), a reconnect does not grant it.
          platformMetadata: reconnectedAtPatch(),
          updatedAt: new Date(),
        })
        .where(eq(connectedAccounts.id, existing.id));
    } else {
      await db.insert(connectedAccounts).values({
        id: accountId,
        userId: resourceUserId,
        workspaceId,
        platform: "linkedin",
        platformUserId: acc.platformUserId,
        platformUsername: acc.platformUsername,
        profileImageUrl,
        encryptedAccessToken: encryptedAccess,
        encryptedRefreshToken: encryptedRefresh,
        tokenExpiresAt,
        tokenStatus: "active",
        isActive: true,
        platformAccountType: acc.platformAccountType,
      });
      // Agency bills accounts above 59: update the add-on (never blocks).
      // Concurrent connects each pass the cap check before inserting: keep the oldest N active.
      await syncConnectedAccountsToLimit(resourceUserId).catch(() => {});
      queueAgencyExtraAccountsSync(resourceUserId, "connect");
    }
  }

  await db.delete(verification).where(eq(verification.id, token));

  return Response.json({ redirectUrl: redirectTo });
}
