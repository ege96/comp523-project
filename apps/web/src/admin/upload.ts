import { DetailedError, Upload } from "tus-js-client";

import { API_BASE_URL } from "../config";

/** The tus `Upload-Metadata` the API accepts besides file name and type. */
export type RecordingMetadata = {
  title: string;
  /** en, ne or new. Left out, the worker detects the language and an admin confirms it. */
  language?: string;
  intervieweeId?: number;
  intervieweeName?: string;
  /** YYYY, YYYY-MM or YYYY-MM-DD. */
  recordedOn?: string;
};

export type UploadHandle = {
  /** Resolves with the new interview's id once the last byte is in. */
  done: Promise<string>;
  /** Stops sending and reporting. The partial upload stays until the worker sweeps it. */
  abort: () => void;
  /** Stops sending and deletes the partial upload from the server. */
  discard: () => void;
};

// The API refuses chunks over 64 MiB; smaller ones also lose less on a dropped connection.
const TARGET_CHUNK_BYTES = 16 * 1024 * 1024;

/**
 * How many bytes the next PATCH sends when `remaining` are still to go.
 *
 * UNC's web firewall, in front of CloudApps, inspects request bodies under about 10 MB and
 * refuses most binary ones with an HTML 403; larger bodies pass. So no piece is smaller than
 * 16 MiB unless the whole rest of the file is: the file is split into pieces of 16 to 32 MiB
 * of near-equal size, and the last piece is never a small remainder.
 */
export function nextChunkBytes(remaining: number): number {
  if (remaining <= 2 * TARGET_CHUNK_BYTES) return remaining;
  return Math.ceil(remaining / Math.floor(remaining / TARGET_CHUNK_BYTES));
}
/** Thrown from a request about to go out after Stop. */
class UploadStopped extends Error {}

// About 90 s of retries before the upload reports an error.
const RETRY_DELAYS_MS = [0, 1_000, 3_000, 5_000, 10_000, 20_000, 30_000];
const INTERVIEW_ID_HEADER = "Upload-Interview-Id";

export function toTusMetadata(file: File, m: RecordingMetadata): Record<string, string> {
  const fields: Record<string, string | number | undefined> = {
    filename: file.name,
    filetype: file.type,
    title: m.title,
    language: m.language,
    interviewee_id: m.intervieweeId,
    interviewee_name: m.intervieweeName,
    recorded_on: m.recordedOn,
  };
  return Object.fromEntries(
    Object.entries(fields).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])),
  );
}

/** The API's reason for refusing an upload, in words an admin can act on. */
export function uploadErrorMessage(error: unknown): string {
  const res = error instanceof DetailedError ? error.originalResponse : null;
  if (!res) return "The upload stopped: the connection to the archive was lost.";
  let detail: unknown;
  try {
    detail = (JSON.parse(res.getBody()) as { detail?: unknown }).detail;
  } catch {
    detail = undefined;
  }
  if (typeof detail === "string") return detail;
  const supportId = /support identifier:\s*(\d+)/i.exec(res.getBody())?.[1];
  if (supportId)
    return (
      `UNC's web firewall blocked part of this upload (support ID ${supportId}). ` +
      "Ask the archive's operator to report it to UNC ITS with that ID."
    );
  if (Array.isArray(detail)) {
    // Pydantic errors: [{loc: ["title"], msg: "..."}]
    return detail
      .map(
        (e: { loc?: (string | number)[]; msg?: string }) =>
          `${String(e.loc?.at(-1) ?? "")}: ${e.msg ?? ""}`,
      )
      .join("; ");
  }
  // The API's own refusals carry a detail, except on HEAD, which has no body.
  if (res.getStatus() === 401 || res.getStatus() === 403)
    return "Your sign-in has expired or isn't an admin account. Sign in again and retry.";
  return `The archive refused the upload (HTTP ${String(res.getStatus())}).`;
}

/**
 * Sends a recording with tus, resuming an earlier attempt at the same file with the same
 * metadata (tus-js-client remembers it in localStorage). The token is fetched before every
 * request, because a multi-GB upload can outlast a Firebase ID token.
 */
export function startUpload(
  file: File,
  metadata: RecordingMetadata,
  {
    getToken,
    onProgress,
  }: {
    getToken: () => Promise<string | null>;
    onProgress: (sent: number, total: number) => void;
  },
): UploadHandle {
  const tusMetadata = toTusMetadata(file, metadata);
  let interviewId: string | undefined;
  let upload: Upload | undefined;
  let aborted = false;
  const done = new Promise<string>((resolve, reject) => {
    upload = new Upload(file, {
      endpoint: `${API_BASE_URL}/api/uploads`,
      metadata: tusMetadata,
      chunkSize: nextChunkBytes(file.size),
      retryDelays: RETRY_DELAYS_MS,
      removeFingerprintOnSuccess: true,
      onBeforeRequest: async (req) => {
        const token = await getToken();
        // Aborting an opened but unsent request does nothing, so don't send once stopped.
        // The DELETE that discards the upload is the exception.
        if (aborted && req.getMethod() !== "DELETE") throw new UploadStopped();
        if (token) req.setHeader("Authorization", `Bearer ${token}`);
      },
      onAfterResponse: (_req, res) => {
        interviewId = res.getHeader(INTERVIEW_ID_HEADER) ?? interviewId;
        // tus reads chunkSize before each PATCH. After a resume or a retry the server's offset
        // can be anywhere, so the pieces are sized again from there.
        const offset = Number(res.getHeader("Upload-Offset"));
        if (upload && Number.isInteger(offset) && offset < file.size)
          upload.options.chunkSize = nextChunkBytes(file.size - offset);
      },
      // A request already on its way can still report progress; after Stop, the row stays
      // stopped.
      onProgress: (sent, total) => {
        if (!aborted) onProgress(sent, total);
      },
      onSuccess: () => {
        if (aborted) return;
        if (interviewId) resolve(interviewId);
        else reject(new Error("The archive didn't say which interview it created."));
      },
      onError: (error) => {
        if (!aborted) reject(error);
      },
    });
    const current = upload;
    void current
      .findPreviousUploads()
      .then((previous) => {
        const same = previous.find(
          (p) => JSON.stringify(p.metadata) === JSON.stringify(tusMetadata),
        );
        if (same) current.resumeFromPreviousUpload(same);
      })
      .catch(() => undefined) // no localStorage: start from the beginning
      .finally(() => {
        if (!aborted) current.start();
      });
  });
  return {
    done,
    abort: () => {
      aborted = true;
      void upload?.abort();
    },
    discard: () => {
      aborted = true;
      // Best effort: if the DELETE fails, the worker's sweep removes the partial upload later.
      upload?.abort(true).catch(() => undefined);
    },
  };
}
