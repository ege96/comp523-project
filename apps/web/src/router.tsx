import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  type RouterHistory,
} from "@tanstack/react-router";
import { z } from "zod";

import { QUEUES } from "./admin/workflow";
import {
  interviewQueries,
  interviewsPageQuery,
  recentInterviewsQuery,
  searchQueries,
  type Viewer,
} from "./api/client";
import { anonymousViewer, readHint } from "./auth/session";
import { AdminGate } from "./components/AdminGate";
import { AppShell } from "./components/AppShell";
import { pickFilters } from "./filters";
import { HomePage } from "./pages/HomePage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { trackSearchOrigins } from "./searchOrigin";

// Only the home page is in the main bundle; others load on demand, preloaded on link hover.

// Cached data, however old, is enough for a loader: the page refreshes what is stale.
const cachedOr = { staleTime: "static" } as const;

/** Starts a public page's requests alongside its code, without holding up the navigation. */
function startQueries(start: (viewer: Viewer) => Promise<unknown>[]) {
  // Someone may be signed in, and who isn't known here: the page asks once it is.
  if (readHint()) return;
  // The page shows any error itself.
  for (const request of start(anonymousViewer)) request.catch(() => undefined);
}

const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: AppShell,
  notFoundComponent: NotFoundPage,
});

const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  loader: ({ context: { queryClient } }) => {
    startQueries((viewer) => [
      queryClient.query({ ...recentInterviewsQuery(viewer), ...cachedOr }),
    ]);
  },
  component: HomePage,
});

// Filters live in the URL so they can be shared; a malformed value is dropped.
const filterSearch = z.object({
  language: z.string().min(1).optional().catch(undefined),
  interviewee: z
    .union([z.number().int(), z.literal("unknown")])
    .optional()
    .catch(undefined),
  from: z.iso.date().optional().catch(undefined),
  to: z.iso.date().optional().catch(undefined),
  undated: z.literal(true).optional().catch(undefined),
  media: z.enum(["audio", "video"]).optional().catch(undefined),
});

const searchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "search",
  validateSearch: filterSearch.extend({ q: z.string().trim().catch("") }),
  loaderDeps: ({ search }) => search,
  loader: ({ context: { queryClient }, deps, preload }) => {
    if (!deps.q) return;
    startQueries((viewer) => [
      queryClient.query({ ...searchQueries.filters(viewer), ...cachedOr }),
      // Hovering a link mustn't run a search on the server.
      ...(preload
        ? []
        : [queryClient.infiniteQuery({ ...searchQueries.moments(viewer, deps), ...cachedOr })]),
    ]);
  },
  component: lazyRouteComponent(() => import("./pages/SearchPage"), "SearchPage"),
});

const interviewsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "interviews",
  // Page 1 stays out of the URL; anything that isn't a page number falls back to it.
  validateSearch: filterSearch.extend({
    page: z.number().int().min(2).optional().catch(undefined),
  }),
  loaderDeps: ({ search }) => search,
  loader: ({ context: { queryClient }, deps }) => {
    startQueries((viewer) => [
      queryClient.query({ ...searchQueries.filters(viewer), ...cachedOr }),
      queryClient.query({
        ...interviewsPageQuery(viewer, deps.page ?? 1, pickFilters(deps)),
        ...cachedOr,
      }),
    ]);
  },
  component: lazyRouteComponent(() => import("./pages/InterviewsPage"), "InterviewsPage"),
});

const interviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "interviews/$interviewId",
  validateSearch: z.object({ t: z.number().int().min(0).optional().catch(undefined) }),
  loader: ({ context: { queryClient }, params: { interviewId }, preload }) => {
    startQueries((viewer) => [
      queryClient.query({ ...interviewQueries.detail(viewer, interviewId), ...cachedOr }),
      // A whole transcript is too much to download for a hovered or touched link.
      ...(preload
        ? []
        : [queryClient.query({ ...interviewQueries.segments(viewer, interviewId), ...cachedOr })]),
    ]);
  },
  component: lazyRouteComponent(() => import("./pages/InterviewPage"), "InterviewPage"),
});

const aboutRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "about",
  component: lazyRouteComponent(() => import("./pages/AboutPage"), "AboutPage"),
});

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "signin",
  component: lazyRouteComponent(() => import("./pages/SignInPage"), "SignInPage"),
});

// Hiding admin screens is only for the UI: the API checks the token on every admin request.
const adminRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "admin",
  component: AdminGate,
});

const adminHomeRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "/",
  validateSearch: z.object({
    view: z.enum(QUEUES).optional().catch(undefined),
    page: z.number().int().min(2).optional().catch(undefined),
  }),
  component: lazyRouteComponent(() => import("./pages/AdminPage"), "AdminPage"),
});

const adminInterviewRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "interviews/$interviewId",
  component: lazyRouteComponent(() => import("./pages/AdminInterviewPage"), "AdminInterviewPage"),
});

const routeTree = rootRoute.addChildren([
  homeRoute,
  searchRoute,
  interviewsRoute,
  interviewRoute,
  aboutRoute,
  signInRoute,
  adminRoute.addChildren([adminHomeRoute, adminInterviewRoute]),
]);

export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
  const router = createRouter({
    routeTree,
    history,
    context: { queryClient },
    defaultPreload: "intent",
    // Loaders run on every visit; the query cache decides what to fetch.
    defaultPreloadStaleTime: 0,
    scrollRestoration: true,
  });
  // Lets the interview viewer offer "Back to results" when opened from a search.
  trackSearchOrigins(router);
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
