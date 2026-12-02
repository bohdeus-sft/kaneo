import { and, eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { githubReviewTable } from "../../apps/api/src/database/schema";
import { requestTaskReview } from "../../apps/api/src/github-integration/controllers/request-task-review";
import { publishEvent } from "../../apps/api/src/events";
import { handleTaskStatusChanged } from "../../apps/api/src/plugins/github/events/task-status-changed";
import { getReviewProvider } from "../../apps/api/src/plugins/github/review/config";
import { handleReviewEvent } from "../../apps/api/src/plugins/github/review/pull-request-event";
import { processReview } from "../../apps/api/src/plugins/github/review/worker";
import { handleIssueCommentCreated } from "../../apps/api/src/plugins/github/webhooks/issue-comment-created";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

const api = vi.hoisted(() => ({
  pull: vi.fn(),
  files: vi.fn(),
  commit: vi.fn(),
  compare: vi.fn(),
  content: vi.fn(),
}));
vi.mock("../../apps/api/src/events", () => ({
  publishEvent: vi.fn(async () => {}),
}));
vi.mock("../../apps/api/src/plugins/github/utils/github-app", () => ({
  getGithubApp: () => null,
  getVerifiedInstallationOctokit: async () => ({
    paginate: api.files,
    rest: {
      pulls: { get: api.pull, listFiles: vi.fn() },
      repos: {
        getCommit: api.commit,
        compareCommitsWithBasehead: api.compare,
        getContent: api.content,
      },
    },
  }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("reviews new commits, records actual merge changes, and imports rejected merges", async () => {
  await resetTestDatabase();
  vi.stubEnv("KANEO_AI_REVIEW_PROVIDER", "openai");
  vi.stubEnv("OPENAI_BASE_URL", "https://sub2api.example.com/v1");
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  const { user, workspace } = await createWorkspaceMember();
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId: project.id,
      number: 1,
      title: "Test task",
      description: "Handle a missing value.",
      status: "in-review",
    })
    .returning();
  const source = {
    repository: { id: 20, name: "repo", owner: { login: "owner" } },
    installation: { id: 10 },
  };
  const binding = {
    repositoryId: 20,
    repositoryOwner: "owner",
    repositoryName: "repo",
    installationId: 10,
    verifiedGithubAccountId: "1",
    verifiedByUserId: user.id,
  };
  const [integration] = await db
    .insert(schema.integrationTable)
    .values({
      projectId: project.id,
      type: "github",
      config: JSON.stringify(binding),
    })
    .returning();
  const [prLink] = await db
    .insert(schema.externalLinkTable)
    .values([
      {
        taskId: task.id,
        integrationId: integration.id,
        resourceType: "pull_request",
        externalId: "5",
        url: "https://github.com/owner/repo/pull/5",
      },
      {
        taskId: task.id,
        integrationId: integration.id,
        resourceType: "issue",
        externalId: "6",
        url: "https://github.com/owner/repo/issues/6",
      },
    ])
    .returning();
  const config = getReviewProvider();
  if (!config) throw new Error("Expected a configured review provider");
  const setModel = async (aiReviewModel: string | null) =>
    db
      .update(schema.integrationTable)
      .set({ config: JSON.stringify({ ...binding, aiReviewModel }) })
      .where(eq(schema.integrationTable.id, integration.id));
  const analyze = vi
    .fn()
    .mockImplementation(async (url: string, options: RequestInit) => {
      expect(url).toBe("https://sub2api.example.com/v1/responses");
      expect(new Headers(options.headers).get("Authorization")).toBe(
        "Bearer test-key",
      );
      const body = JSON.parse(String(options.body));
      expect(body.model).toBe("project-model");
      const input = JSON.parse(body.input);
      expect(input.task.description).toBe("Handle a missing value.");
      return Response.json({
        output: [
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  verdict: "no_findings",
                  summary: input.phase,
                  requirements: [],
                  findings: [],
                }),
              },
            ],
          },
        ],
      });
    });
  vi.stubGlobal("fetch", analyze);
  const file = {
    filename: "app.ts",
    patch: "+return input ?? null;",
    status: "modified",
    changes: 1,
  };
  api.files.mockResolvedValue([file]);
  const comments = () =>
    db
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.taskId, task.id));
  const reportRevision = async (revision: string) => {
    const pull = {
      number: 5,
      state: "open",
      merged: false,
      head: { sha: revision },
      base: { sha: "a".repeat(40), ref: "stage" },
      changed_files: 1,
    };
    api.pull.mockResolvedValue({ data: pull });
    await handleReviewEvent({ ...source, pull_request: pull }, "pull_request");
    await handleReviewEvent({ ...source, pull_request: pull }, "pull_request");
    await processReview(config);
    await processReview(config);
  };
  await reportRevision("a".repeat(40));
  expect(analyze).not.toHaveBeenCalled();
  await setModel("project-model");
  await reportRevision("a".repeat(40));
  await reportRevision("b".repeat(40));
  expect(analyze).toHaveBeenCalledTimes(2);
  const reviews = await comments();
  expect(reviews).toHaveLength(1);
  expect(reviews[0].content).toContain("bbbbbbbbbbbb");
  expect(await requestTaskReview(task.id, prLink.id, workspace.id)).toEqual({
    alreadyPending: false,
  });
  vi.mocked(publishEvent).mockClear();
  await processReview(config);
  expect(analyze).toHaveBeenCalledTimes(3);
  expect(await comments()).toHaveLength(1);
  expect(publishEvent).toHaveBeenCalledWith(
    "comment.updated",
    expect.objectContaining({ taskId: task.id, projectId: project.id }),
  );
  const revision = "c".repeat(40);
  const merged = {
    number: 5,
    state: "closed",
    merged: true,
    merge_commit_sha: revision,
    head: { sha: "b".repeat(40) },
    base: { ref: "stage" },
    commits: 1,
  };
  api.pull.mockResolvedValue({ data: merged });
  api.commit.mockResolvedValue({
    data: { parents: [{ sha: "d".repeat(40) }] },
  });
  api.compare.mockResolvedValue({ data: { files: [file] } });
  api.content.mockResolvedValue({ data: [] });
  await handleReviewEvent({ ...source, pull_request: merged }, "merge");
  await processReview(config);
  expect(api.compare).toHaveBeenCalledWith({
    owner: "owner",
    repo: "repo",
    basehead: "d".repeat(40) + "..." + revision,
  });
  const failed = {
    ...source,
    action: "created",
    issue: { number: 6 },
    comment: {
      id: 7,
      body: "<!-- kaneo-merge-failure -->\nResolve the conflict.",
      html_url: "https://github.com/owner/repo/issues/6#issuecomment-7",
      user: { id: 41898282, login: "github-actions[bot]", avatar_url: "" },
      created_at: new Date().toISOString(),
    },
  };
  await handleIssueCommentCreated(failed);
  await handleIssueCommentCreated(failed);
  await setModel(null);
  await reportRevision("e".repeat(40));
  await handleIssueCommentCreated({
    ...failed,
    comment: {
      ...failed.comment,
      html_url: failed.comment.html_url + "-other",
    },
  });
  expect(analyze).toHaveBeenCalledTimes(4);
  const results = await comments();
  expect(results.map((comment) => comment.externalSource).sort()).toEqual([
    "github-merge-failure",
    "github-merge-review",
    "github-pr-review",
  ]);
  expect(await db.select().from(githubReviewTable)).toHaveLength(3);
});

it("reports conflicts from both branches on Ready to Merge and refreshes the report on a new head", async () => {
  await resetTestDatabase();
  vi.stubEnv("KANEO_AI_REVIEW_PROVIDER", "openai");
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  const { user, workspace } = await createWorkspaceMember();
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId: project.id,
      title: "Test task",
      number: 1,
      status: "ready-to-merge",
    })
    .returning();
  const source = {
    repository: { id: 20, name: "repo", owner: { login: "owner" } },
    installation: { id: 10 },
  };
  const binding = {
    repositoryId: 20,
    repositoryOwner: "owner",
    repositoryName: "repo",
    installationId: 10,
    verifiedGithubAccountId: "1",
    verifiedByUserId: user.id,
    aiReviewModel: "project-model",
  };
  const [integration] = await db
    .insert(schema.integrationTable)
    .values({
      projectId: project.id,
      type: "github",
      config: JSON.stringify(binding, null, 2),
    })
    .returning();
  await db.insert(schema.externalLinkTable).values({
    taskId: task.id,
    integrationId: integration.id,
    resourceType: "pull_request",
    externalId: "5",
    url: "https://github.com/owner/repo/pull/5",
  });
  const config = getReviewProvider();
  if (!config) throw new Error("Expected a configured review provider");

  const ancestor = "a".repeat(40);
  const pull = {
    number: 5,
    state: "open",
    mergeable: false,
    head: { sha: "b".repeat(40), ref: "feature" },
    base: { sha: "c".repeat(40), ref: "stage" },
    changed_files: 2,
  };
  api.pull.mockResolvedValue({ data: pull });
  const baseFile = {
    filename: "app.ts",
    status: "modified",
    changes: 2,
    patch:
      "@@ -7 +7 @@\n-return value;\n-return stale;\n+return localize(value);",
  };
  const headFile = {
    ...baseFile,
    patch: "@@ -7 +7 @@\n-return value;\n+return formatTime(value);",
  };
  const notesFile = {
    filename: "notes.md",
    status: "modified",
    changes: 1,
  };
  api.compare.mockImplementation(async ({ basehead }) => ({
    data: {
      merge_base_commit: { sha: ancestor },
      files:
        basehead === `${ancestor}...${pull.base.sha}`
          ? [baseFile, { ...notesFile, patch: "@@ -1,0 +2 @@\n+Base notes" }]
          : [headFile, { ...notesFile, patch: "@@ -1,0 +2 @@\n+Head notes" }],
    },
  }));
  const analyze = vi.fn(async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    const input = JSON.parse(body.input);
    const finding = {
      files: ["app.ts"],
      cause: "Обе ветки изменили форматирование даты",
      impact: "Дата может потерять локализацию",
      fix: "Передать локаль и часовой пояс в formatTime",
      verification: "Проверить формат даты в двух локалях",
    };
    if (input.candidates) {
      expect(input.candidates).toEqual([
        {
          base: expect.objectContaining({ patch: baseFile.patch }),
          head: expect.objectContaining({ patch: headFile.patch }),
          overlap: true,
        },
        {
          base: expect.objectContaining({ path: notesFile.filename }),
          head: expect.objectContaining({ path: notesFile.filename }),
          overlap: true,
        },
      ]);
    }
    return Response.json({
      output: [
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: JSON.stringify(
                input.candidates
                  ? {
                      technical: [
                        {
                          files: [notesFile.filename],
                          cause:
                            "Обе ветки добавили записи под одним заголовком",
                          impact: "При выборе одной стороны пропадёт запись",
                          fix: "Сохранить обе записи",
                          verification: "Проверить порядок записей в журнале",
                        },
                      ],
                      logical: [finding, { ...finding, files: ["unseen.ts"] }],
                      limitations: "",
                    }
                  : {
                      verdict: "no_findings",
                      summary: "review",
                      requirements: [],
                      findings: [],
                    },
              ),
            },
          ],
        },
      ],
    });
  });
  vi.stubGlobal("fetch", analyze);
  await handleTaskStatusChanged(
    {
      taskId: task.id,
      projectId: project.id,
      userId: user.id,
      title: task.title,
      oldStatus: "in-review",
      newStatus: "ready-to-merge",
    },
    {
      integrationId: integration.id,
      projectId: project.id,
      config: binding,
    },
  );
  await processReview(config);
  const report = () =>
    db.query.activityTable.findFirst({
      where: eq(schema.activityTable.externalSource, "github-merge-check"),
    });
  const blocked = await report();
  expect(blocked?.content).toContain("Слияние заблокировано конфликтами");
  expect(blocked?.content).toContain("Минорные технические конфликты");
  expect(blocked?.content).toContain("Значительные логические конфликты");
  expect(blocked?.content).toContain("Сохранить обе записи");
  expect(blocked?.content).toContain("Передать локаль и часовой пояс");
  expect(blocked?.content).not.toContain("unseen.ts");
  expect(analyze).toHaveBeenCalledTimes(1);
  expect(publishEvent).toHaveBeenCalledWith(
    "comment.updated",
    expect.objectContaining({ taskId: task.id, projectId: project.id }),
  );

  const updated = {
    ...pull,
    head: { ...pull.head, sha: "d".repeat(40) },
    mergeable: true,
  };
  api.pull.mockResolvedValue({ data: { ...updated, mergeable: null } });
  await handleReviewEvent({ ...source, pull_request: updated }, "pull_request");
  await processReview(config);
  await processReview(config);
  expect((await report())?.content).toBe(blocked?.content);

  api.pull.mockResolvedValue({ data: updated });
  await db
    .update(githubReviewTable)
    .set({ nextAttemptAt: new Date() })
    .where(
      and(
        eq(githubReviewTable.kind, "merge_check"),
        eq(githubReviewTable.revision, updated.head.sha),
      ),
    );
  await processReview(config);
  expect(await report()).toEqual(
    expect.objectContaining({
      id: blocked?.id,
      content: expect.stringContaining("не обнаружил конфликтов"),
    }),
  );
  expect(analyze).toHaveBeenCalledTimes(2);
});
