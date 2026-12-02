import {
  buildDiffContext,
  type GitHubClient,
  type ReviewRepository,
} from "./context";
import type { ReviewProvider } from "./config";
import {
  analyzeMergeConflict,
  formatMergeConflict,
} from "./merge-conflict-analysis";
import { readMergeConflictContext } from "./merge-conflict-context";

export async function reviewMergeability(
  github: GitHubClient,
  repository: ReviewRepository,
  revision: string,
  config: ReviewProvider & { model: string },
  task: { title: string; description: string | null },
  finalAttempt: boolean,
) {
  const getPull = async () => (await github.rest.pulls.get(repository)).data;
  const pull = await getPull();
  if (pull.state !== "open" || pull.head.sha !== revision) return null;

  const summary = `PR #${pull.number} · \`${pull.head.ref}\` (\`${revision.slice(0, 12)}\`) → \`${pull.base.ref}\` (\`${pull.base.sha.slice(0, 12)}\`)`;
  if (pull.mergeable === true)
    return `${summary}\n\nGitHub не обнаружил конфликтов слияния для этих ревизий.`;
  if (pull.mergeable !== false) {
    if (!finalAttempt)
      throw new Error("GitHub is still calculating mergeability");
    return `${summary}\n\nGitHub пока не подтвердил, можно ли слить эти ревизии без конфликтов. Проверьте состояние слияния в PR.`;
  }

  const blocked = `${summary}\n\n**Слияние заблокировано конфликтами.** GitHub подтвердил конфликт между этими ревизиями. Файлы для разбора определены по изменениям обеих веток от общего предка.`;
  let explanation: string;
  let fallback = "Не удалось получить изменения обеих веток для анализа.";
  try {
    const evidence = await readMergeConflictContext(
      github,
      {
        owner: repository.owner,
        repo: repository.repo,
      },
      pull,
    );
    const paths = new Set(
      evidence.candidates.flatMap(({ base, head }) => [base.path, head.path]),
    );
    if (paths.size) {
      const candidates = [
        "Пути, изменённые в обеих ветках, для ручной проверки.",
        [...paths].join(", ").slice(0, 3_000),
      ].join("\n\n");
      fallback = `ИИ-анализ недоступен.\n\n${candidates}`;
      const { description } = buildDiffContext([], task.description);
      const result = await analyzeMergeConflict(
        config,
        JSON.stringify({
          task: { title: task.title, description },
          base: { ref: pull.base.ref, sha: pull.base.sha },
          head: { ref: pull.head.ref, sha: revision },
          ...evidence,
        }),
        paths,
      );
      explanation = formatMergeConflict(result);
      if (!result.technical.length && !result.logical.length)
        explanation += `\n\n${candidates}`;
      if (evidence.incomplete)
        explanation +=
          "\n\nGitHub API и лимиты анализа ограничивают доступные патчи. Проверьте остальные конфликтные участки локально.";
    } else {
      explanation =
        "Данные GitHub не позволили определить участки, изменённые в обеих ветках.";
    }
  } catch (error) {
    if (!finalAttempt) throw error;
    explanation = fallback;
  }

  // An old base or head can describe a conflict that has already been resolved.
  const current = await getPull();
  if (current.state !== "open" || current.head.sha !== revision) return null;
  if (
    current.base.sha !== pull.base.sha ||
    current.base.ref !== pull.base.ref ||
    current.head.ref !== pull.head.ref ||
    current.mergeable !== false
  )
    throw new Error("Pull request changed during merge check");

  return [
    blocked,
    explanation,
    `Обновите ветку \`${pull.head.ref}\` с учётом \`${pull.base.ref}\`, разрешите конфликты и прогоните проверки PR перед слиянием.`,
  ].join("\n\n");
}
