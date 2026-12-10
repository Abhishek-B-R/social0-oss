-- Saved captions and hashtag sets for the composer. New table only: touches
-- no existing row or column.
CREATE TABLE IF NOT EXISTS "caption_snippets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"created_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
	"name" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "caption_snippets_user_workspace_idx" ON "caption_snippets" ("user_id", "workspace_id");
