-- When every session of an account was last ended (password change, email
-- change, deactivation). Access tokens issued before it are refused, so they
-- no longer outlive the refresh tokens revoked at the same moment. Null =
-- never ended.
ALTER TABLE "users" ADD COLUMN "sessionsEndedAt" TIMESTAMP(3);

-- Passkey challenges that have been answered, so an answer works once. Rows
-- are deleted by the retention sweep once the challenge itself has expired.
CREATE TABLE "passkey_challenge_uses" (
    "challengeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "passkey_challenge_uses_pkey" PRIMARY KEY ("challengeHash")
);

CREATE INDEX "passkey_challenge_uses_expiresAt_idx" ON "passkey_challenge_uses"("expiresAt");
