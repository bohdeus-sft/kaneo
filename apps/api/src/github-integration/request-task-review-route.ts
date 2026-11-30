import { requireEntitlement } from "../billing/require-entitlement-middleware";
import { createRoute, errorResponse, jsonResponse, z } from "../openapi";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import { workspaceAccess } from "../utils/workspace-access-middleware";

export const requestTaskReviewRoute = createRoute({
  method: "post",
  operationId: "requestGitHubTaskReview",
  path: "/task/{id}/review/{linkId}",
  tags: ["GitHub"],
  summary: "Request another AI review for a task's linked pull request",
  description:
    "Queue the current head of an open GitHub pull request for a task in review. Completed reviews can be requested again; pending reviews are reused. Requires task:update and a configured AI review model and provider. Results update the task activity through the existing review worker.",
  middleware: [
    workspaceAccess.fromTask(),
    requireWorkspacePermission({ task: ["update"] }),
    requireEntitlement,
  ] as const,
  request: {
    params: z.object({
      id: z.string().min(1).max(128),
      linkId: z.string().min(1).max(128),
    }),
  },
  responses: {
    202: jsonResponse(
      "Review queued or already pending",
      z.object({ alreadyPending: z.boolean() }),
    ),
    400: errorResponse("Invalid parameters"),
    403: errorResponse(
      "No access to the task or missing task:update permission",
    ),
    404: errorResponse("Task or active GitHub pull request link not found"),
    409: errorResponse(
      "Task is not in review, pull request is closed, or integration changed or has AI review disabled",
    ),
    502: errorResponse("Could not read the pull request from GitHub"),
    503: errorResponse("AI review provider is not configured"),
  },
});
