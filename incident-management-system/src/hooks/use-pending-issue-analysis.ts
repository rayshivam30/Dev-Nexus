import useSWR from "swr";
import { fetcher } from "@/lib/utils";

interface AnalyzableIssue {
  id: string;
  logs?: Record<string, unknown> | null;
}

// Router refreshes preserve local issue state. Keep an open detail view in sync
// with the worker without resetting assignment fields or comment drafts.
export function usePendingIssueAnalysis<T extends AnalyzableIssue>(
  issue: T | null,
  onUpdate: (updated: T) => void,
) {
  const status = issue?.logs?.aiJobStatus;
  const pending = status === "PENDING" || status === "PROCESSING";
  useSWR<{ issue: T }>(issue && pending ? `/api/issues/${issue.id}` : null, fetcher, {
    refreshInterval: 5_000,
    revalidateOnMount: false,
    onSuccess: ({ issue: updated }) => {
      if (updated.id === issue?.id) onUpdate(updated);
    },
  });
}
