import { client } from "@kaneo/libs";
import { HttpError } from "@/lib/http-error";

export async function requestTaskReview(id: string, linkId: string) {
  const response = await client["github-integration"].task[":id"].review[
    ":linkId"
  ].$post({ param: { id, linkId } });
  if (!response.ok) throw await HttpError.fromResponse(response);
  return response.json();
}
