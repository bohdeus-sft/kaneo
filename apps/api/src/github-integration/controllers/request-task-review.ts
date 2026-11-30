import { and, eq, isNotNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { safeParse } from "valibot";
import db from "../../database";
import {
  externalLinkTable,
  githubReviewTable,
  integrationTable,
  projectTable,
  taskTable,
} from "../../database/schema";
import { activeIntegrationCondition } from "../../plugins/active-integration-condition";
import {
  githubConfigSchema,
  hasVerifiedGitHubBinding,
} from "../../plugins/github/config";
import { getReviewProvider } from "../../plugins/github/review/config";
import { withIntegrationLink } from "../../plugins/github/services/with-integration-link";
import { getVerifiedInstallationOctokit } from "../../plugins/github/utils/github-app";

export async function requestTaskReview(
  id: string,
  linkId: string,
  workspaceId: string,
) {
  const [target] = await db
    .select({
      link: externalLinkTable,
      integration: integrationTable,
      status: taskTable.status,
    })
    .from(externalLinkTable)
    .innerJoin(
      integrationTable,
      eq(externalLinkTable.integrationId, integrationTable.id),
    )
    .innerJoin(
      taskTable,
      and(
        eq(taskTable.id, externalLinkTable.taskId),
        eq(taskTable.projectId, integrationTable.projectId),
      ),
    )
    .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
    .where(
      and(
        eq(taskTable.id, id),
        eq(projectTable.workspaceId, workspaceId),
        eq(externalLinkTable.id, linkId),
        eq(externalLinkTable.resourceType, "pull_request"),
        eq(integrationTable.type, "github"),
        activeIntegrationCondition(),
      ),
    );
  if (!target)
    throw new HTTPException(404, {
      message: "Active GitHub pull request link not found",
    });
  const { link, integration } = target;
  if (target.status !== "in-review")
    throw new HTTPException(409, {
      message: "The task must be in review to request an AI review",
    });
  const parsed = safeParse(githubConfigSchema, JSON.parse(integration.config));
  if (
    !parsed.success ||
    !hasVerifiedGitHubBinding(parsed.output) ||
    !parsed.output.aiReviewModel
  )
    throw new HTTPException(409, {
      message: "Enable AI review in the GitHub integration settings first",
    });
  if (!getReviewProvider())
    throw new HTTPException(503, {
      message: "AI review provider is not configured on this instance",
    });
  const config = parsed.output;
  let revision: string;
  try {
    const github = await getVerifiedInstallationOctokit(config, true);
    const { data: pull } = await github.rest.pulls.get({
      owner: config.repositoryOwner,
      repo: config.repositoryName,
      pull_number: Number(link.externalId),
    });
    if (pull.state !== "open")
      throw new HTTPException(409, {
        message: "The pull request is no longer open",
      });
    revision = pull.head.sha;
    if (!/^[0-9a-f]{40}$/i.test(revision)) throw new Error("Invalid revision");
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(502, {
      message: "Could not read the current pull request from GitHub",
    });
  }
  const result = await withIntegrationLink(
    link,
    { ...integration, project: { workspaceId } },
    async (database) => {
      const task = await database.query.taskTable.findFirst({
        where: eq(taskTable.id, id),
        columns: { status: true },
      });
      if (task?.status !== "in-review")
        throw new HTTPException(409, {
          message: "The task must be in review to request an AI review",
        });
      // A fresh job ID prevents a delayed claim from an earlier run from
      // matching after the attempt counter starts again. The link is locked.
      await database
        .delete(githubReviewTable)
        .where(
          and(
            eq(githubReviewTable.linkId, linkId),
            eq(githubReviewTable.kind, "pull_request"),
            eq(githubReviewTable.revision, revision),
            isNotNull(githubReviewTable.completedAt),
          ),
        );
      const [queued] = await database
        .insert(githubReviewTable)
        .values({ linkId, kind: "pull_request", revision })
        .onConflictDoNothing()
        .returning({ id: githubReviewTable.id });
      return { alreadyPending: !queued };
    },
    { type: "github", config: integration.config },
  );
  if (!result || !("alreadyPending" in result))
    throw new HTTPException(409, {
      message:
        "The task or GitHub integration changed; refresh before requesting a review",
    });
  return result;
}
