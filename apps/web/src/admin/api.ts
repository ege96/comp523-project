import { queryOptions, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";

import { ApiError, getJson, interviewQueries, type Viewer } from "../api/client";
import {
  AdminSegmentListSchema,
  AdminSegmentSchema,
  InterviewCountsSchema,
  InterviewListSchema,
  JobListSchema,
  ReplaceResultSchema,
  RerunConflictSchema,
  RetranslateResultSchema,
  StorageSpaceSchema,
  type AdminSegment,
  type FindReplace,
  type InterviewSummary,
  type InterviewUpdate,
  type ReplaceResult,
  type RerunStep,
  type SegmentEdit,
} from "../api/schemas";
import { API_BASE_URL } from "../config";
import { useAuth } from "../auth/useAuth";
import { isLive } from "./live";

export type Status = InterviewSummary["status"];
type Visibility = InterviewSummary["visibility"];

/** How often admin screens re-ask while the worker is busy, when live updates are down. */
export const PROCESSING_POLL_MS = 10_000;

/** No refetch on focus: the live stream (or polling) refreshes everything when the tab returns. */
export const NO_FOCUS_REFETCH = { refetchOnWindowFocus: false } as const;

// Admin queries share the "interviews" prefix, so one invalidation refreshes public pages too.
export const adminQueries = {
  // Every interview, Private included (the API decides that from the token), newest first.
  interviews: (
    viewer: Viewer,
    {
      status,
      visibility,
      limit,
      offset = 0,
    }: { status?: Status; visibility?: Visibility; limit: number; offset?: number },
  ) =>
    queryOptions({
      queryKey: ["interviews", viewer.key, "admin", { status, visibility, limit, offset }],
      queryFn: async ({ signal }) => {
        const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
        if (status) query.set("status", status);
        if (visibility) query.set("visibility", visibility);
        return getJson(`/api/interviews?${query.toString()}`, InterviewListSchema, {
          token: await viewer.getToken(),
          signal,
        });
      },
      refetchInterval: (q) =>
        !isLive() && q.state.data?.items.some((i) => i.status === "processing")
          ? PROCESSING_POLL_MS
          : false,
      ...NO_FOCUS_REFETCH,
    }),
  // How many interviews of each status and visibility, for the tab counts, in one request.
  counts: (viewer: Viewer) =>
    queryOptions({
      queryKey: ["interviews", viewer.key, "admin", "counts"],
      queryFn: async ({ signal }) =>
        getJson("/api/admin/interview-counts", InterviewCountsSchema, {
          token: await viewer.getToken(),
          signal,
        }),
      ...NO_FOCUS_REFETCH,
    }),
  jobs: (viewer: Viewer, id: string) =>
    queryOptions({
      queryKey: ["interviews", viewer.key, id, "jobs"],
      queryFn: async ({ signal }) =>
        getJson(`/api/interviews/${encodeURIComponent(id)}/jobs`, JobListSchema, {
          token: await viewer.getToken(),
          signal,
        }),
      ...NO_FOCUS_REFETCH,
    }),
  // Every line with its machine text and any edit, for the transcript editor.
  transcript: (viewer: Viewer, id: string) =>
    queryOptions({
      queryKey: ["interviews", viewer.key, id, "transcript"],
      queryFn: async ({ signal }) =>
        getJson(`/api/interviews/${encodeURIComponent(id)}/transcript`, AdminSegmentListSchema, {
          token: await viewer.getToken(),
          signal,
        }),
      // Out-of-date English is refreshed by the worker a few minutes after the last edit.
      refetchInterval: (q) =>
        !isLive() && q.state.data?.items.some((line) => line.english_stale)
          ? PROCESSING_POLL_MS
          : false,
      ...NO_FOCUS_REFETCH,
    }),
  // Room left for uploads, so a batch that won't fit is flagged before it starts.
  storage: (viewer: Viewer) =>
    queryOptions({
      queryKey: ["storage", viewer.key],
      queryFn: async ({ signal }) =>
        getJson("/api/storage", StorageSpaceSchema, { token: await viewer.getToken(), signal }),
      ...NO_FOCUS_REFETCH,
    }),
};

async function patchInterview(token: string | null, id: string, update: InterviewUpdate) {
  const url = `${API_BASE_URL}/api/interviews/${encodeURIComponent(id)}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(update),
  });
  if (!res.ok) throw new ApiError(res.status, url);
}

/** Publish (Public) or hide (Private) an interview. Allowed at any time. */
export function useSetVisibility() {
  const { viewer } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, visibility }: { id: string; visibility: Visibility }) =>
      patchInterview(await viewer.getToken(), id, { visibility }),
    // Search results and filters change too, so refresh everything this viewer has cached.
    onSettled: () =>
      Promise.all(
        ["interviews", "search"].map((prefix) =>
          queryClient.invalidateQueries({ queryKey: [prefix, viewer.key] }),
        ),
      ),
  });
}

/** Only the fields given change; null clears one, and `language: null` means "detected". */
export function useUpdateInterview(interviewId: string) {
  const { viewer } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (update: InterviewUpdate) =>
      patchInterview(await viewer.getToken(), interviewId, update),
    onSettled: () =>
      Promise.all(
        ["interviews", "search"].map((prefix) =>
          queryClient.invalidateQueries({ queryKey: [prefix, viewer.key] }),
        ),
      ),
  });
}

/** Refreshes what a saved transcript edit changes: public transcript, jobs and search. */
function refreshAfterTextEdit(queryClient: QueryClient, viewer: Viewer, interviewId: string) {
  // Replaces any fetch cancelled for the save. Not awaited: the saved lines already show.
  void queryClient.invalidateQueries({
    queryKey: adminQueries.transcript(viewer, interviewId).queryKey,
  });
  const search = queryClient.invalidateQueries({ queryKey: ["search", viewer.key] });
  // While live, the queued search update arrives as a change and refreshes the rest.
  if (isLive()) return search;
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: interviewQueries.segments(viewer, interviewId).queryKey,
    }),
    queryClient.invalidateQueries({ queryKey: adminQueries.jobs(viewer, interviewId).queryKey }),
    search,
  ]);
}

async function patchSegment(
  token: string | null,
  id: string,
  seq: number,
  edit: SegmentEdit,
): Promise<AdminSegment> {
  const url = `${API_BASE_URL}/api/interviews/${encodeURIComponent(id)}/segments/${String(seq)}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(edit),
  });
  if (!res.ok) throw new ApiError(res.status, url);
  const parsed = AdminSegmentSchema.safeParse(await res.json().catch(() => undefined));
  if (!parsed.success) throw new ApiError(res.status, url);
  return parsed.data;
}

/** Saves one line's correction; null goes back to the machine text. */
export function useEditSegment(interviewId: string) {
  const { viewer } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ seq, edit }: { seq: number; edit: SegmentEdit }) =>
      patchSegment(await viewer.getToken(), interviewId, seq, edit),
    onSuccess: async (saved) => {
      const { queryKey } = adminQueries.transcript(viewer, interviewId);
      // A fetch still running may have read the old line, and would overwrite the saved one.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(
        queryKey,
        (old) => old && { items: old.items.map((line) => (line.seq === saved.seq ? saved : line)) },
      );
      return refreshAfterTextEdit(queryClient, viewer, interviewId);
    },
    // The line may have changed on the server, or the interview may be gone: re-read both.
    onError: () =>
      queryClient.invalidateQueries({ queryKey: ["interviews", viewer.key, interviewId] }),
  });
}

async function postReplace(
  token: string | null,
  id: string,
  body: FindReplace,
): Promise<ReplaceResult> {
  const url = `${API_BASE_URL}/api/interviews/${encodeURIComponent(id)}/transcript/replace`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new ApiError(res.status, url);
  const parsed = ReplaceResultSchema.safeParse(await res.json().catch(() => undefined));
  if (!parsed.success) throw new ApiError(res.status, url);
  return parsed.data;
}

/** Replaces a phrase in every line; each changed line becomes an ordinary edit. */
export function useReplaceText(interviewId: string) {
  const { viewer } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: FindReplace) =>
      postReplace(await viewer.getToken(), interviewId, body),
    onSuccess: async ({ items }) => {
      if (items.length === 0) return;
      const changed = new Map(items.map((line) => [line.seq, line]));
      const { queryKey } = adminQueries.transcript(viewer, interviewId);
      // As for a single line: an older fetch must not overwrite the replaced text.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(
        queryKey,
        (old) => old && { items: old.items.map((line) => changed.get(line.seq) ?? line) },
      );
      return refreshAfterTextEdit(queryClient, viewer, interviewId);
    },
    // Lines may have changed on the server, or the interview may be gone: re-read both.
    onError: () =>
      queryClient.invalidateQueries({ queryKey: ["interviews", viewer.key, interviewId] }),
  });
}

/** Re-translate the lines whose English is out of date now, instead of after the delay. */
export function useRetranslate(interviewId: string) {
  const { viewer } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const token = await viewer.getToken();
      const url = `${API_BASE_URL}/api/interviews/${encodeURIComponent(interviewId)}/retranslate`;
      const res = await fetch(url, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new ApiError(res.status, url);
      const parsed = RetranslateResultSchema.safeParse(await res.json().catch(() => undefined));
      if (!parsed.success) throw new ApiError(res.status, url);
      return parsed.data;
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ["interviews", viewer.key, interviewId] }),
  });
}

/** Transcribing again was refused because this many lines have corrections. */
export class CorrectionsWouldBeLost extends Error {
  constructor(readonly correctedLines: number) {
    super(`${String(correctedLines)} corrected lines would be replaced`);
    this.name = "CorrectionsWouldBeLost";
  }
}

/**
 * Runs a processing step again. Transcribing over corrections fails with
 * `CorrectionsWouldBeLost` unless `replaceCorrections` is set.
 */
export function useRerun(interviewId: string) {
  const { viewer } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      step,
      replaceCorrections = false,
    }: {
      step: RerunStep;
      replaceCorrections?: boolean;
    }) => {
      const token = await viewer.getToken();
      const url = `${API_BASE_URL}/api/interviews/${encodeURIComponent(interviewId)}/rerun`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ step, replace_corrections: replaceCorrections }),
      });
      if (res.status === 409) {
        const conflict = RerunConflictSchema.safeParse(await res.json().catch(() => undefined));
        if (conflict.success)
          throw new CorrectionsWouldBeLost(conflict.data.detail.corrected_lines);
      }
      if (!res.ok) throw new ApiError(res.status, url);
    },
    onSettled: () =>
      Promise.all(
        ["interviews", "search"].map((prefix) =>
          queryClient.invalidateQueries({ queryKey: [prefix, viewer.key] }),
        ),
      ),
  });
}

/** Marks this tab's own delete, so its page doesn't report it as someone else's. */
export function deleteMutationKey(interviewId: string) {
  return ["deleteInterview", interviewId] as const;
}

/** Deleting was refused because the interview is published (visitors could be on it). */
export class StillPublished extends Error {
  constructor() {
    super("Unpublish the interview before deleting it");
    this.name = "StillPublished";
  }
}

/**
 * Deletes an interview for good (refused while published). Its cache entries are dropped, not
 * refetched, so going back never flashes the deleted page.
 */
export function useDeleteInterview(interviewId: string) {
  const { viewer } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: deleteMutationKey(interviewId),
    mutationFn: async () => {
      const token = await viewer.getToken();
      const url = `${API_BASE_URL}/api/interviews/${encodeURIComponent(interviewId)}`;
      const res = await fetch(url, {
        method: "DELETE",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (res.status === 409) throw new StillPublished();
      // Already gone (another admin, another tab): the outcome the admin wanted.
      if (!res.ok && res.status !== 404) throw new ApiError(res.status, url);
    },
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: ["interviews", viewer.key, interviewId] });
      await Promise.all(
        ["interviews", "search", "storage"].map((prefix) =>
          queryClient.invalidateQueries({
            queryKey: [prefix, viewer.key],
            // Not the deleted interview's own queries: refetched, they'd only be 404s.
            predicate: (query) => query.queryKey[2] !== interviewId,
          }),
        ),
      );
    },
  });
}
