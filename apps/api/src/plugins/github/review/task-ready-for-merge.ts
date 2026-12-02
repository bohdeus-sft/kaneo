import { eq } from "drizzle-orm";
import { taskTable } from "../../../database/schema";
import { sameConfig } from "../../sync/same-config";
import type { PluginContext, TaskStatusChangedEvent } from "../../types";
import { type GitHubConfig, hasVerifiedGitHubBinding } from "../config";
import { findExternalLinksByTask } from "../services/link-manager";
import { withIntegrationLink } from "../services/with-integration-link";
import { getVerifiedInstallationOctokit } from "../utils/github-app";
import { getReviewProvider } from "./config";
import { enqueueReview, mergeReviewStatus } from "./queue";

export async function queueTaskMergeChecks(
  event: TaskStatusChangedEvent,
  context: PluginContext,
) {
  if (
    event.newStatus !== mergeReviewStatus ||
    event.oldStatus === mergeReviewStatus
  )
    return;
  const config = context.config as GitHubConfig;
  if (
    !hasVerifiedGitHubBinding(config) ||
    !config.aiReviewModel ||
    !getReviewProvider()
  )
    return;

  const links = (await findExternalLinksByTask(event.taskId)).filter(
    (link) =>
      link.integrationId === context.integrationId &&
      link.resourceType === "pull_request",
  );
  if (!links.length) return;
  const github = await getVerifiedInstallationOctokit(config, true);
  const integration = { id: context.integrationId, projectId: event.projectId };
  for (const link of links) {
    const { data: pull } = await github.rest.pulls.get({
      owner: config.repositoryOwner,
      repo: config.repositoryName,
      pull_number: Number(link.externalId),
    });
    if (pull.state !== "open") continue;
    await withIntegrationLink(
      link,
      integration,
      async (database) => {
        const task = await database.query.taskTable.findFirst({
          where: eq(taskTable.id, event.taskId),
          columns: { status: true },
        });
        if (task?.status === mergeReviewStatus)
          await enqueueReview(
            database,
            link.id,
            "merge_check",
            pull.head.sha,
            true,
          );
      },
      {
        type: "github",
        validate: (binding) =>
          sameConfig(binding.config, JSON.stringify(config)),
      },
    );
  }
}
