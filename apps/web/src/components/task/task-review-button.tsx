import { RotateCwIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { stopCardEvents } from "@/components/task-chips/stop-card-events";
import { Button } from "@/components/ui/button";
import { useRequestTaskReview } from "@/hooks/mutations/github-integration/use-request-task-review";
import { toast } from "@/lib/toast";

export function TaskReviewButton({
  taskId,
  linkId,
  number,
}: {
  taskId: string;
  linkId: string;
  number: string;
}) {
  const { t } = useTranslation();
  const { mutateAsync, isPending } = useRequestTaskReview(taskId, linkId);

  async function request() {
    if (isPending) return;
    try {
      const result = await mutateAsync();
      toast.success(
        result.alreadyPending
          ? t("tasks:aiReview.alreadyPending")
          : t("tasks:aiReview.queued"),
      );
    } catch {
      toast.error(t("tasks:aiReview.error"));
    }
  }

  return (
    <Button
      {...stopCardEvents}
      type="button"
      size="xs"
      variant="outline"
      loading={isPending}
      aria-label={t("tasks:aiReview.requestFor", { number })}
      onClick={(event) => {
        event.stopPropagation();
        void request();
      }}
    >
      <RotateCwIcon aria-hidden="true" />
      {t("tasks:aiReview.request")} #{number}
    </Button>
  );
}
