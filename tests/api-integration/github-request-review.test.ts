import { eq } from "drizzle-orm";
import { beforeEach, afterEach, expect, it, vi } from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { githubReviewTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import {
  claimReview,
  currentClaim,
} from "../../apps/api/src/plugins/github/review/queue";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

const github = vi.hoisted(() => ({ pull: vi.fn() }));
vi.mock("../../apps/api/src/plugins/github/utils/github-app", () => ({
  getVerifiedInstallationOctokit: async () => ({
    rest: { pulls: { get: github.pull } },
  }),
}));

beforeEach(async () => {
  await resetTestDatabase();
  vi.stubEnv("KANEO_AI_REVIEW_PROVIDER", "openai");
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  github.pull.mockReset().mockResolvedValue({
    data: { state: "open", head: { sha: "a".repeat(40) } },
  });
});
afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const { user, workspace } = await createWorkspaceMember();
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId: project.id,
      number: 1,
      title: "Review me",
      status: "in-review",
    })
    .returning();
  const [integration] = await db
    .insert(schema.integrationTable)
    .values({
      projectId: project.id,
      type: "github",
      config: JSON.stringify({
        repositoryOwner: "owner",
        repositoryName: "repo",
        repositoryId: 20,
        installationId: 10,
        verifiedGithubAccountId: "1",
        verifiedByUserId: user.id,
        aiReviewModel: "test-model",
      }),
    })
    .returning();
  const [link] = await db
    .insert(schema.externalLinkTable)
    .values({
      taskId: task.id,
      integrationId: integration.id,
      resourceType: "pull_request",
      externalId: "5",
      url: "https://github.com/owner/repo/pull/5",
    })
    .returning();
  mockAuthenticatedSession(user);
  const { app } = createApp();
  const request = (taskId = task.id, linkId = link.id) =>
    app.request(`/api/github-integration/task/${taskId}/review/${linkId}`, {
      method: "POST",
    });
  return { user, workspace, project, task, integration, link, request };
}

it("reuses queued and claimed jobs, and allows a completed revision to be reviewed again", async () => {
  const { request, link } = await fixture();
  const responses = await Promise.all([request(), request()]);
  expect(responses.map((r) => r.status)).toEqual([202, 202]);
  const bodies = await Promise.all(responses.map((r) => r.json()));
  expect(bodies).toContainEqual({ alreadyPending: false });
  expect(bodies).toContainEqual({ alreadyPending: true });
  const job = await claimReview();
  expect(job?.linkId).toBe(link.id);
  expect(await (await request()).json()).toEqual({ alreadyPending: true });
  const [pending] = await db.select().from(githubReviewTable);
  expect(pending.attempts).toBe(1);
  await db
    .update(githubReviewTable)
    .set({ completedAt: new Date() })
    .where(eq(githubReviewTable.id, pending.id));
  expect(await (await request()).json()).toEqual({ alreadyPending: false });
  const jobs = await db.select().from(githubReviewTable);
  expect(jobs).toHaveLength(1);
  expect(jobs[0].id).not.toBe(pending.id);
  expect(jobs[0]).toMatchObject({
    attempts: 0,
    completedAt: null,
    revision: "a".repeat(40),
  });
  const rerun = await claimReview();
  expect(rerun?.attempts).toBe(1);
  const outdated = await db
    .update(githubReviewTable)
    .set({ completedAt: new Date() })
    .where(currentClaim(pending))
    .returning();
  expect(outdated).toHaveLength(0);
});

it("enforces authentication, workspace permissions, and the task's own PR binding", async () => {
  const { user, workspace, task, request } = await fixture();
  const outsider = await createWorkspaceMember();
  mockAuthenticatedSession(outsider.user);
  expect((await request()).status).toBe(404);
  mockAnonymousSession();
  expect((await request()).status).toBe(401);
  mockAuthenticatedSession(user);
  const [otherTask] = await db
    .insert(schema.taskTable)
    .values({
      projectId: task.projectId,
      number: 2,
      title: "Other task",
      status: "in-review",
    })
    .returning();
  expect((await request(otherTask.id)).status).toBe(404);
  await db
    .update(schema.workspaceUserTable)
    .set({ role: "guest" })
    .where(eq(schema.workspaceUserTable.workspaceId, workspace.id));
  expect((await request()).status).toBe(403);
  expect(github.pull).not.toHaveBeenCalled();
  expect(await db.select().from(githubReviewTable)).toHaveLength(0);
});

it("requests a merge check for the latest head and reuses an automatic check already queued", async () => {
  const { task, link, request } = await fixture();
  const revision = "b".repeat(40);
  await db
    .update(schema.taskTable)
    .set({ status: "ready-to-merge" })
    .where(eq(schema.taskTable.id, task.id));
  await db.insert(githubReviewTable).values([
    {
      linkId: link.id,
      kind: "merge_check",
      revision: "a".repeat(40),
      completedAt: new Date(),
    },
    { linkId: link.id, kind: "merge_check", revision },
  ]);
  github.pull.mockResolvedValue({
    data: { state: "open", head: { sha: revision } },
  });

  const pending = await request();
  expect(pending.status).toBe(202);
  expect(await pending.json()).toEqual({ alreadyPending: true });
  const automatic = await claimReview();
  if (!automatic) throw new Error("Expected the automatic check");
  expect(automatic).toMatchObject({
    linkId: link.id,
    kind: "merge_check",
    revision,
  });
  await db
    .update(githubReviewTable)
    .set({ completedAt: new Date() })
    .where(eq(githubReviewTable.id, automatic.id));

  const repeated = await request();
  expect(repeated.status).toBe(202);
  expect(await repeated.json()).toEqual({ alreadyPending: false });
  const manual = await claimReview();
  expect(manual).toMatchObject({
    linkId: link.id,
    kind: "merge_check",
    revision,
  });
  expect(manual?.id).not.toBe(automatic.id);
  expect(await db.select().from(githubReviewTable)).toHaveLength(2);
});

it("rejects tasks outside review, closed PRs, disabled reviews, and missing providers", async () => {
  const { task, integration, request } = await fixture();
  await db
    .update(schema.taskTable)
    .set({ status: "in-progress" })
    .where(eq(schema.taskTable.id, task.id));
  expect((await request()).status).toBe(409);
  await db
    .update(schema.taskTable)
    .set({ status: "in-review" })
    .where(eq(schema.taskTable.id, task.id));
  github.pull.mockResolvedValueOnce({
    data: { state: "closed", head: { sha: "a".repeat(40) } },
  });
  expect((await request()).status).toBe(409);
  vi.stubEnv("OPENAI_API_KEY", "");
  expect((await request()).status).toBe(503);
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  await db
    .update(schema.integrationTable)
    .set({
      config: JSON.stringify({
        ...JSON.parse(integration.config),
        aiReviewModel: null,
      }),
    })
    .where(eq(schema.integrationTable.id, integration.id));
  expect((await request()).status).toBe(409);
  await db
    .update(schema.integrationTable)
    .set({ isActive: false })
    .where(eq(schema.integrationTable.id, integration.id));
  expect((await request()).status).toBe(404);
  expect(await db.select().from(githubReviewTable)).toHaveLength(0);
});

it("does not queue when GitHub is unavailable or the integration changes during the request", async () => {
  const { integration, request } = await fixture();
  github.pull.mockRejectedValueOnce(new Error("unavailable"));
  expect((await request()).status).toBe(502);
  github.pull.mockImplementationOnce(async () => {
    await db
      .update(schema.integrationTable)
      .set({ isActive: false })
      .where(eq(schema.integrationTable.id, integration.id));
    return { data: { state: "open", head: { sha: "a".repeat(40) } } };
  });
  expect((await request()).status).toBe(409);
  expect(await db.select().from(githubReviewTable)).toHaveLength(0);
});
