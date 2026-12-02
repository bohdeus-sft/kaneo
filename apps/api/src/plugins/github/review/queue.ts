import { and, asc, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import db from "../../../database";
import { githubReviewTable } from "../../../database/schema";
import type { IntegrationDatabase } from "../services/integration-task-scope";

export type ReviewJob = typeof githubReviewTable.$inferSelect;
export const MAX_REVIEW_ATTEMPTS = 3;
export const mergeReviewStatus = "ready-to-merge";

export async function enqueueReview(
  database: IntegrationDatabase,
  linkId: string,
  kind: ReviewJob["kind"],
  revision: string,
  repeatCompleted = false,
) {
  if (!/^[0-9a-f]{40}$/i.test(revision)) return false;
  if (repeatCompleted) {
    // Callers hold the link lock. A new job ID invalidates any old claims.
    await database
      .delete(githubReviewTable)
      .where(
        and(
          eq(githubReviewTable.linkId, linkId),
          eq(githubReviewTable.kind, kind),
          eq(githubReviewTable.revision, revision),
          isNotNull(githubReviewTable.completedAt),
        ),
      );
  }
  const [queued] = await database
    .insert(githubReviewTable)
    .values({ linkId, kind, revision })
    .onConflictDoNothing()
    .returning({ id: githubReviewTable.id });
  return Boolean(queued);
}

export async function claimReview() {
  return db.transaction(async (tx) => {
    const [job] = await tx
      .select()
      .from(githubReviewTable)
      .where(
        and(
          isNull(githubReviewTable.completedAt),
          lte(githubReviewTable.nextAttemptAt, new Date()),
        ),
      )
      .orderBy(asc(githubReviewTable.nextAttemptAt), asc(githubReviewTable.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!job) return null;

    // Give HTTP requests time to finish while permitting recovery after a crash.
    const [claimed] = await tx
      .update(githubReviewTable)
      .set({
        attempts: job.attempts + 1,
        nextAttemptAt: sql`(now() AT TIME ZONE 'utc') + interval '5 minutes'`,
      })
      .where(eq(githubReviewTable.id, job.id))
      .returning();
    return claimed ?? null;
  });
}

export function currentClaim(job: ReviewJob) {
  return and(
    eq(githubReviewTable.id, job.id),
    eq(githubReviewTable.attempts, job.attempts),
    isNull(githubReviewTable.completedAt),
  );
}
