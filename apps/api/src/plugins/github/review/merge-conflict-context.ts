import {
  isPrivateReviewFile,
  redactPrivateKeys,
  type GitHubClient,
  type ReviewFile,
  type ReviewPull,
} from "./context";

const compareFileLimit = 300;
const candidateLimit = 40;
const patchBudget = 80_000;

function patchHunks(patch: string | undefined) {
  if (!patch) return [];
  return Array.from(
    patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm),
    ({ index, 1: start, 2: count }) => {
      const line = Number(start);
      return {
        index,
        start: line,
        end: line + Math.max(0, Number(count ?? 1) - 1),
      };
    },
  );
}

function overlappingHunks(base: ReviewFile, head: ReviewFile) {
  const headHunks = patchHunks(head.patch);
  for (const baseHunk of patchHunks(base.patch)) {
    const headHunk = headHunks.find(
      (hunk) => hunk.start <= baseHunk.end && baseHunk.start <= hunk.end,
    );
    if (headHunk) return { base: baseHunk.index, head: headHunk.index };
  }
  return null;
}

function matchingFiles(baseFiles: ReviewFile[], headFiles: ReviewFile[]) {
  const byPath = new Map<string, ReviewFile>();
  for (const file of baseFiles) {
    byPath.set(file.filename, file);
    if (file.previous_filename) byPath.set(file.previous_filename, file);
  }
  return headFiles.flatMap((head) => {
    const base =
      byPath.get(head.filename) ??
      (head.previous_filename && byPath.get(head.previous_filename));
    return base ? [{ base, head, overlap: overlappingHunks(base, head) }] : [];
  });
}

function summarizeFile(file: ReviewFile, limit: number, overlapIndex = 0) {
  const patch = file.patch && redactPrivateKeys(file.patch);
  const reduced = (patch?.length ?? 0) > limit;
  // Redaction can change offsets. Use the start whenever the excerpt was redacted.
  const start = reduced && patch === file.patch ? overlapIndex : 0;
  return {
    path: file.filename,
    previousPath: file.previous_filename,
    status: file.status,
    patch: patch?.slice(start, start + limit),
    incomplete:
      (!patch && file.changes > 0) ||
      reduced ||
      patch?.length !== file.patch?.length,
  };
}

export async function readMergeConflictContext(
  github: GitHubClient,
  repository: { owner: string; repo: string },
  pull: ReviewPull,
) {
  const compare = (base: string, head: string) =>
    github.rest.repos.compareCommitsWithBasehead({
      ...repository,
      basehead: `${base}...${head}`,
      per_page: 1,
    });
  const { data: head } = await compare(pull.base.sha, pull.head.sha);
  const ancestor = head.merge_base_commit.sha;
  const { data: base } = await compare(ancestor, pull.base.sha);
  const baseFiles = base.files ?? [];
  const headFiles = head.files ?? [];
  const matches = matchingFiles(baseFiles, headFiles);
  const visible = matches.filter(
    ({ base, head }) =>
      !isPrivateReviewFile(base) && !isPrivateReviewFile(head),
  );
  const selected = visible
    .sort((a, b) => Number(Boolean(b.overlap)) - Number(Boolean(a.overlap)))
    .slice(0, candidateLimit);
  const limit = Math.min(
    8_000,
    Math.floor(patchBudget / (2 * Math.max(1, selected.length))),
  );
  const candidates = selected.map(({ base, head, overlap }) => ({
    base: summarizeFile(base, limit, overlap?.base),
    head: summarizeFile(head, limit, overlap?.head),
    overlap: overlap !== null,
  }));

  return {
    ancestor,
    candidates,
    incomplete:
      baseFiles.length >= compareFileLimit ||
      headFiles.length >= compareFileLimit ||
      headFiles.length < pull.changed_files ||
      !base.files ||
      !head.files ||
      matches.length !== candidates.length ||
      candidates.some(({ base, head }) => base.incomplete || head.incomplete),
  };
}
