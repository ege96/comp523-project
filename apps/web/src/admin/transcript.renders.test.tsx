import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AdminSegment } from "../api/schemas";
import { interviewDetail } from "../test/fixtures";
import { fakeAuthClient, renderApp, stubApi } from "../test/renderApp";

// Every row formats its own start time when it renders, so the arguments name the rows.
const formatted = vi.hoisted(() => [] as number[]);
vi.mock("../format", async (original) => {
  const format = await original<typeof import("../format")>();
  return {
    ...format,
    formatClock: (ms: number) => {
      formatted.push(ms);
      return format.formatClock(ms);
    },
  };
});

const SLOW = { timeout: 5000 };

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const base = `/api/interviews/${interviewDetail.id}`;
const line = (seq: number, start_ms: number, original: string): AdminSegment => ({
  seq,
  start_ms,
  end_ms: start_ms + 5_000,
  language: "ne",
  original_machine: original,
  original_edited: null,
  english_machine: null,
  english_edited: null,
  edited_at: null,
  english_stale: false,
  english_edit_stale: false,
  edited_by: null,
});
const lines = [line(0, 1_000, "alpha"), line(1, 61_000, "bravo"), line(2, 121_000, "charlie")];

const rendered = () =>
  [...new Set(formatted.splice(0))].filter((ms) => lines.some((l) => l.start_ms === ms));

async function open(extra: Parameters<typeof stubApi>[0] = {}) {
  stubApi({
    "/api/auth/me": { body: { id: 1, email: "someone@example.org" } },
    [base]: { body: interviewDetail },
    [`${base}/jobs`]: { body: { items: [] } },
    [`${base}/transcript`]: { body: { items: lines } },
    ...extra,
  });
  renderApp(`/admin/interviews/${interviewDetail.id}`, fakeAuthClient({ signedIn: true }));
  await screen.findByText("charlie", {}, SLOW);
  return screen.getByLabelText<HTMLAudioElement>("Recording");
}

const tick = (audio: HTMLAudioElement, seconds: number) => {
  audio.currentTime = seconds;
  fireEvent.timeUpdate(audio);
};

describe("transcript editor rendering", () => {
  it("re-renders only the rows a playback tick changes", async () => {
    const audio = await open();
    tick(audio, 61.5);
    rendered();
    tick(audio, 62);
    expect(rendered()).toEqual([]);
    tick(audio, 121.5);
    expect(rendered()).toEqual([61_000, 121_000]);
  });

  it("re-renders only the row being typed in, or newly matched by find", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Edit line at 0:01" }));
    rendered();
    fireEvent.change(screen.getByRole("textbox", { name: "Original" }), {
      target: { value: "alpha more" },
    });
    expect(rendered()).toEqual([1_000]);

    fireEvent.click(screen.getByRole("button", { name: "Find and replace" }));
    rendered();
    fireEvent.change(screen.getByRole("textbox", { name: "Find" }), {
      target: { value: "charl" },
    });
    expect(rendered()).toEqual([121_000]);
  });

  it("stops the line it started, though the row's callbacks never change", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue(undefined);
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Play line at 1:01" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop line at 1:01" }));
    expect(pause).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Play line at 1:01" })).toBeTruthy();
  });

  it("goes on to the following line when saving takes this one out of the filter", async () => {
    const saved = { ...lines[0], english_edited: "Alpha" };
    const routes = { [`${base}/segments/0`]: { body: saved } };
    await open(routes);
    fireEvent.click(screen.getByRole("button", { name: "No English 3" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit line at 0:01" }));
    fireEvent.change(screen.getByRole("textbox", { name: "English" }), {
      target: { value: "Alpha" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save & next" }));
    expect(await screen.findByRole("form", { name: "Edit line at 1:01" })).toBeTruthy();
  });
});
