import type { FastifyInstance } from "fastify";
import { and, count, eq } from "drizzle-orm";
import { resolveRequestActor, unauthorized } from "../../middleware/auth.js";
import { db } from "../../db/index.js";
import { connectedAccounts, postPublications } from "../../db/schema.js";
import { deleteConnectedAccount } from "../../lib/delete-connected-account.js";
import { revokeAccountGrant } from "../../lib/revoke-account-grant.js";
import { queueAgencyExtraAccountsSync } from "../../lib/extra-accounts.js";
import { requireWorkspacePermissionForActor } from "../../lib/workspace/session.js";
import { connectionScopeCondition } from "../../lib/workspace/context.js";

export async function registerAccountsRoutes(app: FastifyInstance) {
  app.get("/accounts", async (request, reply) => {
    const actor = await resolveRequestActor(request);
    if (!actor) return reply.status(401).send(unauthorized());

    const ws = await requireWorkspacePermissionForActor(
      actor,
      "view_connections",
    );
    if (!ws.ok) {
      return reply.status(ws.statusCode).send({ error: ws.error });
    }

    const accounts = await db.query.connectedAccounts.findMany({
      where: connectionScopeCondition(ws.ctx),
      columns: {
        id: true,
        platform: true,
        platformUsername: true,
        profileImageUrl: true,
        isActive: true,
        isTwitterPremium: true,
        tokenExpiresAt: true,
        tokenStatus: true,
        platformMetadata: true,
      },
    });

    return accounts;
  });

  app.get("/accounts/:id", async (request, reply) => {
    const actor = await resolveRequestActor(request);
    if (!actor) return reply.status(401).send(unauthorized());
    const { id: accountId } = request.params as { id: string };

    const ws = await requireWorkspacePermissionForActor(
      actor,
      "view_connections",
    );
    if (!ws.ok) {
      return reply.status(ws.statusCode).send({ error: ws.error });
    }

    const [account] = await db
      .select({
        id: connectedAccounts.id,
        platform: connectedAccounts.platform,
        platformUsername: connectedAccounts.platformUsername,
      })
      .from(connectedAccounts)
      .where(
        and(
          eq(connectedAccounts.id, accountId),
          connectionScopeCondition(ws.ctx)!,
        ),
      )
      .limit(1);

    if (!account) {
      return reply.status(404).send({ error: "Account not found" });
    }

    const [row] = await db
      .select({ value: count() })
      .from(postPublications)
      .where(eq(postPublications.connectedAccountId, accountId));

    return {
      ...account,
      publicationCount: Number(row?.value ?? 0),
    };
  });

  app.delete("/accounts/:id", async (request, reply) => {
    const actor = await resolveRequestActor(request);
    if (!actor) return reply.status(401).send(unauthorized());
    const { id: accountId } = request.params as { id: string };

    const ws = await requireWorkspacePermissionForActor(
      actor,
      "manage_connections",
    );
    if (!ws.ok) {
      return reply.status(ws.statusCode).send({ error: ws.error });
    }

    const [account] = await db
      .select()
      .from(connectedAccounts)
      .where(
        and(
          eq(connectedAccounts.id, accountId),
          connectionScopeCondition(ws.ctx)!,
        ),
      )
      .limit(1);

    if (!account) {
      return reply.status(404).send({ error: "Account not found" });
    }

    // Best effort; skipped while another row still uses the same grant.
    await revokeAccountGrant(account);

    await deleteConnectedAccount(accountId);
    // Agency: one account fewer to bill (never below 0, no mid-cycle refund).
    queueAgencyExtraAccountsSync(account.userId, "disconnect");

    return { success: true };
  });

  app.post("/accounts/refresh-premium", async (request, reply) => {
    const actor = await resolveRequestActor(request);
    if (!actor) return reply.status(401).send(unauthorized());
    const { refreshTwitterPremium } = await import(
      "../../connect/refresh-twitter-premium.js"
    );
    const { runRouteHandler } = await import("../../lib/run-route-handler.js");
    await runRouteHandler(request, reply, refreshTwitterPremium);
  });
}
