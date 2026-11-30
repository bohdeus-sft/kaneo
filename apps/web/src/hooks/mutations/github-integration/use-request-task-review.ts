import { useIsMutating, useMutation } from "@tanstack/react-query";
import { requestTaskReview } from "@/fetchers/github-integration/request-task-review";

export function useRequestTaskReview(taskId: string, linkId: string) {
  const mutationKey = ["github-task-review", taskId, linkId];
  const pending = useIsMutating({ mutationKey });
  const mutation = useMutation({
    mutationKey,
    mutationFn: () => requestTaskReview(taskId, linkId),
    retry: false,
  });
  return { ...mutation, isPending: pending > 0 || mutation.isPending };
}
