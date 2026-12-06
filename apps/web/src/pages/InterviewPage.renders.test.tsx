import { cleanup, fireEvent, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LinePair } from "../components/LinePair";
import { interviewDetail, segments } from "../test/fixtures";
import { renderApp, stubApi } from "../test/renderApp";

// A row renders its LinePair whenever it renders, so the originals name the rows.
const rendered = vi.hoisted(() => [] as string[]);
vi.mock("../components/LinePair", async (original) => {
  const actual = await original<{ LinePair: typeof LinePair }>();
  return {
    LinePair: (props: ComponentProps<typeof LinePair>) => {
      rendered.push(props.original);
      return <actual.LinePair {...props} />;
    },
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const base = `/api/interviews/${interviewDetail.id}`;
const items = ["zero", "one", "two", "three"].map((original_text, seq) => ({
  ...segments.items[0],
  seq,
  start_ms: seq * 10_000,
  end_ms: seq * 10_000 + 10_000,
  original_text,
}));
const rows = () => rendered.splice(0);

async function open() {
  stubApi({ [base]: { body: interviewDetail }, [`${base}/segments`]: { body: { items } } });
  renderApp(`/interviews/${interviewDetail.id}`);
  await screen.findByText("three");
  const audio = document.querySelector("audio") as HTMLAudioElement;
  return (seconds: number) => {
    audio.currentTime = seconds;
    fireEvent.seeked(audio);
  };
}

describe("interview viewer rendering", () => {
  it("re-renders only the old and new current lines as playback moves", async () => {
    const moveTo = await open();
    moveTo(11);
    rows();
    moveTo(12);
    expect(rows()).toEqual([]);
    moveTo(21);
    expect(rows()).toEqual(["one", "two"]);
  });

  it("re-renders only the lines a find matches", async () => {
    await open();
    rows();
    fireEvent.change(screen.getByRole("searchbox", { name: "Find in transcript" }), {
      target: { value: "thr" },
    });
    expect(rows()).toEqual(["three"]);
    expect(document.querySelector("mark")?.textContent).toBe("thr");
  });

  it("follows playback onto the next line while the previous one is on screen", async () => {
    const moveTo = await open();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 10, 10, 10),
    );
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    moveTo(11);
    scroll.mockClear();
    moveTo(21);
    expect(scroll.mock.contexts).toEqual([screen.getByText("two").closest("li")]);
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("scrolls to a linked line only after the router has placed the new page", async () => {
    stubApi({});
    const router = renderApp("/about");
    await screen.findByRole("heading", { level: 1 });
    const { queryClient } = router.options.context;
    const { id } = interviewDetail;
    queryClient.setQueryData(["interviews", "anon", id], interviewDetail);
    queryClient.setQueryData(["interviews", "anon", id, "segments"], { items });
    const at: string[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {
      at.push(router.state.status);
    });
    await router.navigate({
      to: "/interviews/$interviewId",
      params: { interviewId: id },
      search: { t: 21_000 },
    });
    await vi.waitFor(() => {
      expect(at).toEqual(["idle"]);
    });
  });
});
