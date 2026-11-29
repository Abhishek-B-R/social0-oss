-- Signup attribution + founder lifecycle emails. Additive, nullable or empty
-- defaults, touches no existing value.
ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "signup_source" text;
ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "signup_attribution" jsonb;
ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "lifecycle_emails" jsonb DEFAULT '{}'::jsonb NOT NULL;
