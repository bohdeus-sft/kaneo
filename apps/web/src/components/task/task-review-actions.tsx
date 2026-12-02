import useGetGithubIntegration from "@/hooks/queries/github-integration/use-get-github-integration";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import type { ExternalLink } from "@/types/external-link";
import { cn } from "@/lib/cn";
import { TaskReviewButton } from "./task-review-button";

export function TaskReviewActions({
  taskId,
  projectId,
  mergeCheck,
  externalLinks,
  className,
}: {
  taskId: string;
  projectId: string;
  mergeCheck?: boolean;
  className?: string;
  externalLinks:
    | (Pick<
        ExternalLink,
        "id" | "integrationId" | "resourceType" | "externalId"
      > & { metadata: unknown })[]
    | null
    | undefined;
}) {
  const candidates = (externalLinks ?? []).filter((link) => {
    const metadata = link.metadata;
    const closed =
      typeof metadata === "object" &&
      metadata !== null &&
      (("merged" in metadata && metadata.merged === true) ||
        ("state" in metadata && metadata.state === "closed"));
    return (
      link.resourceType === "pull_request" && link.integrationId && !closed
    );
  });
  const { canUpdateTasks } = useWorkspacePermission();
  const { data: integration } = useGetGithubIntegration(projectId, {
    enabled: candidates.length > 0 && canUpdateTasks(),
  });
  if (!canUpdateTasks() || !integration?.isActive || !integration.aiReviewModel)
    return null;
  const links = candidates.filter(
    (link) => link.integrationId === integration.id,
  );
  if (!links.length) return null;
  return (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {links.map((link) => (
        <TaskReviewButton
          key={link.id}
          taskId={taskId}
          linkId={link.id}
          number={link.externalId}
          mergeCheck={mergeCheck}
        />
      ))}
    </div>
  );
}
