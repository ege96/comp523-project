import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAppRouter } from "./router";
import { interviewDetail, interviewSummary, segments } from "./test/fixtures";
import { fakeAuthClient, renderApp, stubApi } from "./test/renderApp";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const id = interviewSummary.id;
const detail = `/api/interviews/${id}`;
const api = {
  "/api/auth/me": { body: { id: 1, email: "someone@example.org" } },
  "/api/interviews": { body: { items: [interviewSummary], total: 21 } },
  "/api/search": { body: { items: [], interviews: [], has_more: false, search_mode: "hybrid" } },
  "/api/search/filters": { body: { languages: [], interviewees: [] } },
  [detail]: { body: interviewDetail },
  [`${detail}/segments`]: { body: segments },
};

const publicPages: [string, string[]][] = [
  ["/", ["/api/interviews"]],
  ["/interviews?page=2&language=ne", ["/api/search/filters", "/api/interviews"]],
  ["/search?q=rituals&language=ne", ["/api/search/filters", "/api/search"]],
  [`/interviews/${id}`, [detail, `${detail}/segments`]],
];

const makeRouter = (path: string) =>
  createAppRouter(new QueryClient(), createMemoryHistory({ initialEntries: [path] }));

const paths = (calls: { path: string }[]) => calls.map((c) => c.path).sort();
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("route loaders", () => {
  it.each(publicPages)("asks for %s's data before anything renders", async (path, expected) => {
    const calls = stubApi(api);
    await makeRouter(path).load();
    await settle();
    expect(paths(calls)).toEqual([...expected].sort());
    expect(calls.every((c) => c.auth === null)).toBe(true);
  });

  it("doesn't hold up the navigation while the API is slow", async () => {
    const fetch = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal("fetch", fetch);
    const router = makeRouter(`/interviews/${id}`);
    await router.load();
    expect(router.state.status).toBe("idle");
    expect(fetch).toHaveBeenCalled();
  });

  it.each(publicPages)("leaves %s to the page when someone may be signed in", async (path) => {
    localStorage.setItem("swayambhu.auth.v1", "1");
    const calls = stubApi(api);
    await makeRouter(path).load();
    await settle();
    expect(calls).toEqual([]);
  });

  it("doesn't search or download a transcript just because a link is hovered", async () => {
    const calls = stubApi(api);
    const router = makeRouter("/about");
    await router.preloadRoute({ to: "/search", search: { q: "rituals" } });
    await router.preloadRoute({ to: "/interviews/$interviewId", params: { interviewId: id } });
    await settle();
    expect(paths(calls)).toEqual([detail, "/api/search/filters"].sort());
  });

  it.each(publicPages)("shares %s's requests with the page", async (path, expected) => {
    const calls = stubApi(api);
    renderApp(path);
    await screen.findByRole("heading", { level: 1 });
    await settle();
    expect(paths(calls).filter((p) => expected.includes(p))).toEqual([...expected].sort());
  });

  it("asks as the signed-in admin only", async () => {
    const calls = stubApi(api);
    renderApp(`/interviews/${id}`, fakeAuthClient({ signedIn: true }));
    await screen.findByText("Original text A");
    await settle();
    const data = calls.filter((c) => c.path.startsWith(detail));
    expect(data.map((c) => c.auth)).toEqual(["Bearer tok", "Bearer tok"]);
  });
});
