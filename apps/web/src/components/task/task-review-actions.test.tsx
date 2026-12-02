import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ExternalLink } from "@/types/external-link";
import { TaskReviewActions } from "./task-review-actions";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  canUpdate: true,
  integration: {
    id: "github",
    isActive: true,
    aiReviewModel: "test-model" as string | null,
  },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({ canUpdateTasks: () => mocks.canUpdate }),
}));
vi.mock(
  "@/hooks/queries/github-integration/use-get-github-integration",
  () => ({ default: () => ({ data: mocks.integration }) }),
);
vi.mock("@/fetchers/github-integration/request-task-review", () => ({
  requestTaskReview: mocks.request,
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: mocks.success, error: mocks.error },
}));

const link: ExternalLink = {
  id: "pr",
  taskId: "task",
  integrationId: "github",
  resourceType: "pull_request",
  externalId: "5",
  url: "https://github.com/o/r/pull/5",
  title: null,
  metadata: null,
};
function show(links = [link], parentClick = vi.fn(), mergeCheck = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <div onClick={parentClick} role="presentation">
        <TaskReviewActions
          taskId="task"
          projectId="project"
          externalLinks={links}
          mergeCheck={mergeCheck}
        />
      </div>
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.canUpdate = true;
  mocks.integration.isActive = true;
  mocks.integration.aiReviewModel = "test-model";
});
afterEach(cleanup);

it("requests the linked PR without opening the task and disables the button while submitting", async () => {
  let finish: ((value: { alreadyPending: boolean }) => void) | undefined;
  mocks.request.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const parentClick = vi.fn();
  show([link], parentClick);
  const button = screen.getByRole("button");
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  expect(mocks.request).toHaveBeenCalledExactlyOnceWith("task", "pr");
  expect(parentClick).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(mocks.request).toHaveBeenCalledTimes(1);
  finish?.({ alreadyPending: false });
  await waitFor(() =>
    expect(mocks.success).toHaveBeenCalledWith("tasks:aiReview.queued"),
  );
  await waitFor(() => expect(button).toBeEnabled());
});

it("reports an already pending review", async () => {
  mocks.request.mockResolvedValue({ alreadyPending: true });
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() =>
    expect(mocks.success).toHaveBeenCalledWith("tasks:aiReview.alreadyPending"),
  );
});

it("offers a merge conflict recheck for the linked PR", async () => {
  mocks.request.mockResolvedValue({ alreadyPending: false });
  show([link], vi.fn(), true);
  fireEvent.click(
    screen.getByRole("button", { name: "tasks:aiReview.requestMergeFor" }),
  );
  await waitFor(() =>
    expect(mocks.request).toHaveBeenCalledExactlyOnceWith("task", "pr"),
  );
  expect(screen.getByRole("button")).toHaveTextContent(
    "tasks:aiReview.requestMerge #5",
  );
});

it("shows an error without automatically retrying the request", async () => {
  mocks.request.mockRejectedValue(new Error("unavailable"));
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() =>
    expect(mocks.error).toHaveBeenCalledWith("tasks:aiReview.error"),
  );
  expect(mocks.request).toHaveBeenCalledTimes(1);
});

it("hides review for closed, merged, unrelated, and unlinked resources", () => {
  show([
    { ...link, metadata: { state: "closed" } },
    { ...link, id: "merged", metadata: { merged: true } },
    { ...link, id: "gitlab", integrationId: "gitlab" },
    { ...link, id: "manual", integrationId: null },
    { ...link, id: "issue", resourceType: "issue" },
  ]);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it.each(["permission", "inactive", "disabled"])(
  "hides review when %s is unavailable",
  (reason) => {
    if (reason === "permission") mocks.canUpdate = false;
    if (reason === "inactive") mocks.integration.isActive = false;
    if (reason === "disabled") mocks.integration.aiReviewModel = null;
    show();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  },
);
