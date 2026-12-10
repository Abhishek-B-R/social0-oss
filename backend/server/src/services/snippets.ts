import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { captionSnippets } from "@/db/schema";
import { requireWorkspaceSession } from "@/lib/workspace/session";

/**
 * Saved captions and hashtag sets ("snippets") the composer inserts.
 * Scoped like posts: resource owner + workspace (null = Main), so a team
 * workspace shares one library. Anyone who can create posts can use and
 * edit it.
 */

export const SNIPPET_LIMITS = { name: 60, body: 5000, perScope: 200 } as const;

export type CaptionSnippet = {
  id: string;
  name: string;
  body: string;
  updatedAt: string;
};

export type SnippetResult =
  | { success: true; snippet: CaptionSnippet }
  | { success: false; error: string };

type CleanResult =
  | { ok: true; value: { name: string; body: string } }
  | { ok: false; error: string };

export function cleanSnippetInput(input: { name?: unknown; body?: unknown }): CleanResult {
  if (!input || typeof input !== "object") return { ok: false, error: "Invalid snippet" };
  const { name, body } = input;
  if (typeof body !== "string" || (name !== undefined && name !== null && typeof name !== "string")) {
    return { ok: false, error: "Invalid snippet" };
  }
  const cleanBody = body.trim();
  if (!cleanBody) return { ok: false, error: "Add some text to save." };
  if (cleanBody.length > SNIPPET_LIMITS.body) {
    return { ok: false, error: `Snippets can be up to ${SNIPPET_LIMITS.body.toLocaleString("en-US")} characters.` };
  }
  let cleanName = typeof name === "string" ? name.trim() : "";
  if (cleanName.length > SNIPPET_LIMITS.name) {
    return { ok: false, error: `Names can be up to ${SNIPPET_LIMITS.name} characters.` };
  }
  if (!cleanName) {
    const firstLine = cleanBody.split("\n").find((l) => l.trim()) ?? cleanBody;
    cleanName = firstLine.trim().slice(0, SNIPPET_LIMITS.name);
  }
  return { ok: true, value: { name: cleanName, body: cleanBody } };
}

function scope(ctx: { resourceUserId: string; workspaceId: string | null }) {
  return and(
    eq(captionSnippets.userId, ctx.resourceUserId),
    ctx.workspaceId
      ? eq(captionSnippets.workspaceId, ctx.workspaceId)
      : isNull(captionSnippets.workspaceId),
  );
}

function toDto(row: typeof captionSnippets.$inferSelect): CaptionSnippet {
  return {
    id: row.id,
    name: row.name,
    body: row.body,
    updatedAt: row.updatedAt.toISOString(),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function listSnippets(): Promise<CaptionSnippet[]> {
  const ws = await requireWorkspaceSession("create_posts");
  if (!ws.ok) return [];
  const rows = await db
    .select()
    .from(captionSnippets)
    .where(scope(ws.ctx))
    .orderBy(asc(sql`lower(${captionSnippets.name})`), asc(captionSnippets.createdAt))
    .limit(SNIPPET_LIMITS.perScope);
  return rows.map(toDto);
}

export async function createSnippet(input: { name?: string; body: string }): Promise<SnippetResult> {
  const ws = await requireWorkspaceSession("create_posts");
  if (!ws.ok) return { success: false, error: ws.error };
  const clean = cleanSnippetInput(input);
  if (!clean.ok) return { success: false, error: clean.error };

  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(captionSnippets)
    .where(scope(ws.ctx));
  if (count >= SNIPPET_LIMITS.perScope) {
    return { success: false, error: `You can save up to ${SNIPPET_LIMITS.perScope} snippets. Delete one first.` };
  }

  const [row] = await db
    .insert(captionSnippets)
    .values({
      userId: ws.ctx.resourceUserId,
      workspaceId: ws.ctx.workspaceId,
      createdByUserId: ws.ctx.actorUserId,
      ...clean.value,
    })
    .returning();
  if (!row) return { success: false, error: "Couldn't save the snippet. Try again." };
  return { success: true, snippet: toDto(row) };
}

export async function updateSnippet(
  id: string,
  input: { name?: string; body: string },
): Promise<SnippetResult> {
  const ws = await requireWorkspaceSession("create_posts");
  if (!ws.ok) return { success: false, error: ws.error };
  if (typeof id !== "string" || !UUID_RE.test(id)) return { success: false, error: "Snippet not found" };
  const clean = cleanSnippetInput(input);
  if (!clean.ok) return { success: false, error: clean.error };
  const [row] = await db
    .update(captionSnippets)
    .set({ ...clean.value, updatedAt: new Date() })
    .where(and(eq(captionSnippets.id, id), scope(ws.ctx)))
    .returning();
  if (!row) return { success: false, error: "Snippet not found" };
  return { success: true, snippet: toDto(row) };
}

export async function deleteSnippet(id: string): Promise<{ success: boolean; error?: string }> {
  const ws = await requireWorkspaceSession("create_posts");
  if (!ws.ok) return { success: false, error: ws.error };
  if (typeof id !== "string" || !UUID_RE.test(id)) return { success: false, error: "Snippet not found" };
  const deleted = await db
    .delete(captionSnippets)
    .where(and(eq(captionSnippets.id, id), scope(ws.ctx)))
    .returning({ id: captionSnippets.id });
  return deleted.length > 0 ? { success: true } : { success: false, error: "Snippet not found" };
}
