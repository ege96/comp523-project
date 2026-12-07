import { DetailedError, type HttpResponse, type UploadOptions } from "tus-js-client";
import { afterEach, expect, it, vi } from "vitest";

// A stand-in for tus-js-client's Upload: records its options and plays back one upload.
type Fake = {
  options?: UploadOptions;
  previous: { metadata: Record<string, string> }[];
  resumed: unknown;
};
const fake = vi.hoisted((): Fake => ({ previous: [], resumed: null }));

vi.mock("tus-js-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("tus-js-client")>();
  class Upload {
    options: UploadOptions;
    constructor(_file: File, options: UploadOptions) {
      this.options = options;
      fake.options = options;
    }
    findPreviousUploads() {
      return Promise.resolve(fake.previous);
    }
    resumeFromPreviousUpload(p: unknown) {
      fake.resumed = p;
    }
    start() {}
    abort() {
      return Promise.resolve();
    }
  }
  return { ...actual, Upload };
});

const { nextChunkBytes, startUpload, toTusMetadata, uploadErrorMessage } = await import("./upload");

afterEach(() => {
  fake.options = undefined;
  fake.previous = [];
  fake.resumed = null;
});

const file = new File(["x"], "talk.mp3", { type: "audio/mpeg" });

function response(status: number, body: string, headers: Record<string, string> = {}) {
  return {
    getStatus: () => status,
    getBody: () => body,
    getHeader: (h: string) => headers[h],
    getUnderlyingObject: () => null,
  } satisfies HttpResponse;
}

it("sends only the metadata it has, resumes the same upload, and resolves with the interview", async () => {
  const metadata = { title: "T", intervieweeId: 7, recordedOn: "2019-05" };
  expect(toTusMetadata(file, metadata)).toEqual({
    filename: "talk.mp3",
    filetype: "audio/mpeg",
    title: "T",
    interviewee_id: "7",
    recorded_on: "2019-05",
  });

  // An earlier attempt with other details isn't resumed; one with the same details is.
  fake.previous = [
    { metadata: { ...toTusMetadata(file, metadata), title: "Other" } },
    { metadata: toTusMetadata(file, metadata) },
  ];
  const handle = startUpload(file, metadata, {
    getToken: () => Promise.resolve("tok"),
    onProgress: vi.fn(),
  });
  await vi.waitFor(() => {
    expect(fake.resumed).toBe(fake.previous[1]);
  });

  const options = fake.options;
  if (!options) throw new Error("no upload created");
  expect(options.chunkSize).toBeLessThanOrEqual(64 * 1024 * 1024);
  const headers: Record<string, string> = {};
  await options.onBeforeRequest?.({
    setHeader: (k: string, v: string) => (headers[k] = v),
  } as never);
  expect(headers).toEqual({ Authorization: "Bearer tok" });

  await options.onAfterResponse?.(
    null as never,
    response(204, "", { "Upload-Interview-Id": "abc" }),
  );
  options.onSuccess?.({ lastResponse: response(204, "") });
  await expect(handle.done).resolves.toBe("abc");
});

it("explains refusals", () => {
  const refused = (status: number, body: string) =>
    uploadErrorMessage(
      Object.assign(new DetailedError("x"), { originalResponse: response(status, body) }),
    );
  expect(refused(413, '{"detail": "Recordings can be at most 10 bytes"}')).toBe(
    "Recordings can be at most 10 bytes",
  );
  expect(refused(422, '{"detail": [{"loc": ["title"], "msg": "too short"}]}')).toBe(
    "title: too short",
  );
  expect(refused(401, "")).toMatch(/sign-in has expired/);
  const firewall =
    "<html><title>Access to resource denied</title><li>Your support identifier: 1255</li>";
  expect(refused(403, firewall)).toMatch(/firewall blocked .*support ID 1255/);
  expect(uploadErrorMessage(new Error("offline"))).toMatch(/connection/);
});

it("sends nothing and reports nothing once stopped", async () => {
  const onProgress = vi.fn();
  let token!: (t: string) => void;
  const handle = startUpload(
    file,
    { title: "T" },
    {
      getToken: () => new Promise((resolve) => (token = resolve)),
      onProgress,
    },
  );
  await vi.waitFor(() => {
    expect(fake.options).toBeDefined();
  });
  const options = fake.options;
  if (!options) throw new Error("no upload created");

  // Stop lands while a chunk's request waits for its token: tus would still send it.
  const headers: Record<string, string> = {};
  const before = options.onBeforeRequest?.({
    getMethod: () => "PATCH",
    setHeader: (k: string, v: string) => (headers[k] = v),
  } as never);
  handle.abort();
  token("tok");
  await expect(before).rejects.toThrow();
  expect(headers).toEqual({});

  // A request already on its way finishing afterwards changes nothing.
  options.onProgress?.(10, 20);
  options.onError?.(new Error("aborted"));
  options.onSuccess?.({ lastResponse: response(204, "") });
  expect(onProgress).not.toHaveBeenCalled();
  const settled = await Promise.race([
    handle.done.then(
      () => "settled",
      () => "settled",
    ),
    new Promise((resolve) => setTimeout(resolve, 20, "pending")),
  ]);
  expect(settled).toBe("pending");
});

it("lets the DELETE that discards a stopped upload go out", async () => {
  const handle = startUpload(
    file,
    { title: "T" },
    {
      getToken: () => Promise.resolve("tok"),
      onProgress: vi.fn(),
    },
  );
  await vi.waitFor(() => {
    expect(fake.options).toBeDefined();
  });
  handle.discard();
  const headers: Record<string, string> = {};
  await fake.options?.onBeforeRequest?.({
    getMethod: () => "DELETE",
    setHeader: (k: string, v: string) => (headers[k] = v),
  } as never);
  expect(headers).toEqual({ Authorization: "Bearer tok" });
});

const MiB = 1024 * 1024;

it("never sends a piece under 16 MiB unless that is all that is left", () => {
  // UNC's firewall refuses binary bodies under about 10 MB. 41,072,205 bytes used to end in a
  // 7 MiB piece.
  for (const size of [1, 10 * MiB, 32 * MiB, 32 * MiB + 1, 41_072_205, 48 * MiB + 1, 3e9]) {
    const pieces: number[] = [];
    for (let sent = 0; sent < size;) {
      const piece = nextChunkBytes(size - sent);
      pieces.push(piece);
      sent += piece;
    }
    expect(pieces.reduce((a, b) => a + b)).toBe(size);
    for (const piece of pieces) {
      expect(piece).toBeGreaterThanOrEqual(Math.min(size, 16 * MiB));
      expect(piece).toBeLessThanOrEqual(32 * MiB);
    }
  }
});

it("sizes the pieces again from the offset the server reports", async () => {
  const big = { name: "talk.mp4", type: "video/mp4", size: 100 * MiB } as File;
  startUpload(big, { title: "T" }, { getToken: () => Promise.resolve("tok"), onProgress: vi.fn() });
  await vi.waitFor(() => {
    expect(fake.options).toBeDefined();
  });
  const options = fake.options;
  if (!options) throw new Error("no upload created");
  expect(options.chunkSize).toBe(nextChunkBytes(100 * MiB));

  // A resume finds 60 MiB on the server: the last 40 MiB go as two 20 MiB pieces.
  await options.onAfterResponse?.(
    null as never,
    response(200, "", { "Upload-Offset": String(60 * MiB) }),
  );
  expect(options.chunkSize).toBe(20 * MiB);
});
