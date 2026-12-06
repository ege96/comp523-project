import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AdminSegment, InterviewDetail, Job } from "../api/schemas";
import { interviewDetail } from "../test/fixtures";
import { fakeAuthClient, renderApp, stubApi } from "../test/renderApp";
import { readChanges, retryDelay } from "./live";

const SLOW = { timeout: 5000 };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A streamed SSE body the test writes to, the way the API sends it. */
function sseStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    body,
    send: (text: string) => {
      controller.enqueue(encoder.encode(text));
    },
    end: () => {
      controller.close();
    },
  };
}

describe("reading the change stream", () => {
  it("parses events split across chunks, ignores keep-alives, and sends the token", async () => {
    const stream = sseStream();
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(stream.body, { headers: { "Content-Type": "text/event-stream" } }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const seen: string[] = [];
    const done = readChanges("tok", new AbortController().signal, {
      onReady: () => seen.push("ready"),
      onChange: (id) => seen.push(`change ${id}`),
      onResync: () => seen.push("resync"),
    });
    stream.send("event: ready\ndata: {}\n\n: ping\n\nevent: cha");
    stream.send('nge\ndata: {"interview_id": "abc"}\n\nevent: resync\ndata: {}\n\n');
    stream.end();
    expect(await done).toBe(200);
    expect(seen).toEqual(["ready", "change abc", "resync"]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/api\/admin\/changes$/);
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok");
  });

  it("returns the status when the API refuses", async () => {
    stubApi({});
    const handlers = { onReady: vi.fn(), onChange: vi.fn(), onResync: vi.fn() };
    expect(await readChanges(null, new AbortController().signal, handlers)).toBe(404);
    expect(handlers.onReady).not.toHaveBeenCalled();
  });

  it("waits a random, capped, growing time between retries", () => {
    expect(retryDelay(0, () => 1)).toBe(1_000);
    expect(retryDelay(3, () => 1)).toBe(8_000);
    expect(retryDelay(20, () => 1)).toBe(30_000);
    expect(retryDelay(20, () => 0)).toBe(500);
  });
});

describe("the admin page with live updates", () => {
  const processing: InterviewDetail = {
    ...interviewDetail,
    status: "processing",
    status_detail: "Transcribing",
    translation_status: "pending",
  };
  const job = (kind: string, state: Job["state"]): Job => ({
    kind,
    state,
    attempts: 1,
    max_attempts: 3,
    last_error: null,
    created_at: "2026-10-14T00:00:00Z",
    finished_at: null,
  });
  const line: AdminSegment = {
    seq: 0,
    start_ms: 0,
    end_ms: 5_000,
    language: "ne",
    original_machine: "Freshly transcribed line",
    original_edited: null,
    english_machine: null,
    english_edited: null,
    edited_at: null,
    english_stale: false,
    english_edit_stale: false,
    edited_by: null,
  };
  const base = `/api/interviews/${processing.id}`;

  it("shows the transcript and the new status as soon as a step finishes", async () => {
    const routes: Parameters<typeof stubApi>[0] = {
      "/api/auth/me": { body: { id: 1, email: "someone@example.org" } },
      [base]: { body: processing },
      [`${base}/jobs`]: { body: { items: [job("transcribe", "running")] } },
      [`${base}/transcript`]: { body: { items: [] } },
    };
    stubApi(routes);
    const stubbed = vi.mocked(fetch);
    const stream = sseStream();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) =>
        input.endsWith("/api/admin/changes")
          ? Promise.resolve(new Response(stream.body))
          : stubbed(input, init),
      ),
    );
    renderApp(`/admin/interviews/${processing.id}`, fakeAuthClient({ signedIn: true }));

    expect(await screen.findByText(/no transcript yet/, {}, SLOW)).toBeTruthy();
    stream.send("event: ready\ndata: {}\n\n");
    // Going live re-reads everything once; let that finish before counting.
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The worker finishes transcribing; the stream says so and the page re-reads.
    routes[base] = { body: { ...processing, status_detail: "Translating" } };
    routes[`${base}/jobs`] = {
      body: { items: [job("transcribe", "done"), job("translate", "running")] },
    };
    routes[`${base}/transcript`] = { body: { items: [line] } };
    const transcriptReads = () =>
      vi.mocked(fetch).mock.calls.filter(([url]) => url === `${base}/transcript`).length;
    const before = transcriptReads();
    stream.send(`event: change\ndata: {"interview_id": "${processing.id}"}\n\n`);

    expect(await screen.findByText("Freshly transcribed line", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Translating")).toBeTruthy();
    // Re-read once per change, not again when the new status shows.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(transcriptReads() - before).toBe(1);
    stream.end();
  });

  /**
   * The admin page, live, with one line loaded. `holdNextRead` makes the next transcript read
   * answer only when released, with what was stored when it was asked.
   */
  async function liveTranscript(extra: Parameters<typeof stubApi>[0] = {}) {
    const routes: Parameters<typeof stubApi>[0] = {
      "/api/auth/me": { body: { id: 1, email: "someone@example.org" } },
      [base]: { body: { ...processing, status: "done", status_detail: null } },
      [`${base}/jobs`]: { body: { items: [] } },
      [`${base}/transcript`]: { body: { items: [line] } },
      ...extra,
    };
    stubApi(routes);
    const stubbed = vi.mocked(fetch);
    const stream = sseStream();
    let held: Promise<void> | null = null;
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input.endsWith("/api/admin/changes")) return new Response(stream.body);
        const response = stubbed(input, init);
        if (input === `${base}/transcript`) {
          reads += 1;
          const wait = held;
          held = null;
          await wait;
        }
        return response;
      }),
    );
    renderApp(`/admin/interviews/${processing.id}`, fakeAuthClient({ signedIn: true }));
    expect(await screen.findByText("Freshly transcribed line", {}, SLOW)).toBeTruthy();
    stream.send("event: ready\ndata: {}\n\n");
    await new Promise((resolve) => setTimeout(resolve, 300));

    return {
      routes,
      stream,
      reads: () => reads,
      change: () => {
        stream.send(`event: change\ndata: {"interview_id": "${processing.id}"}\n\n`);
      },
      holdNextRead: () => {
        let release!: () => void;
        held = new Promise<void>((resolve) => {
          release = resolve;
        });
        return release;
      },
    };
  }

  /** Waits for a change's batched refresh to ask for the transcript. */
  const readStarted = (page: { reads: () => number }, count: number) =>
    vi.waitFor(() => {
      expect(page.reads()).toBe(count);
    });

  it("reads again when a change arrives while an earlier read is still running", async () => {
    const page = await liveTranscript();
    const before = page.reads();
    const release = page.holdNextRead();
    page.change();
    await readStarted(page, before + 1);

    // Committed after that read was answered, so only a new read can see it.
    page.routes[`${base}/transcript`] = {
      body: { items: [{ ...line, original_edited: "Second change" }] },
    };
    page.change();

    expect(await screen.findByText("Second change", {}, SLOW)).toBeTruthy();
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText("Second change")).toBeTruthy();
    page.stream.end();
  });

  it.each(["one line", "find and replace"])(
    "doesn't let a read already running overwrite a save of %s",
    async (kind) => {
      const saved = { ...line, original_edited: "Saved correction" };
      const page = await liveTranscript({
        [`${base}/segments/0`]: { body: saved },
        [`${base}/transcript/replace`]: { body: { items: [saved], skipped: 0 } },
      });
      const before = page.reads();
      const release = page.holdNextRead();
      page.change();
      await readStarted(page, before + 1);
      page.routes[`${base}/transcript`] = { body: { items: [saved] } };

      if (kind === "one line") {
        await userEvent.click(screen.getByRole("button", { name: "Edit line at 0:00" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Original" }), {
          target: { value: "Saved correction" },
        });
        await userEvent.click(screen.getByRole("button", { name: "Save" }));
      } else {
        await userEvent.click(screen.getByRole("button", { name: "Find and replace" }));
        const panel = await screen.findByRole("form", { name: "Find and replace" });
        fireEvent.change(within(panel).getByRole("textbox", { name: "Find" }), {
          target: { value: "Freshly transcribed line" },
        });
        fireEvent.change(within(panel).getByRole("textbox", { name: "Replace with" }), {
          target: { value: "Saved correction" },
        });
        await userEvent.click(within(panel).getByRole("button", { name: /^Check 1 line/ }));
        await userEvent.click(within(panel).getByRole("button", { name: /^Replace in 1 line/ }));
      }
      expect(await screen.findByText("Saved correction", { selector: "p" }, SLOW)).toBeTruthy();
      release();
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(screen.getByText("Saved correction", { selector: "p" })).toBeTruthy();
      expect(screen.queryByText("Freshly transcribed line", { selector: "p" })).toBeNull();
      page.stream.end();
    },
  );
});
