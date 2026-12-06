import type { Viewer } from "../api/client";

// Set while someone is signed in, so a later visit loads Firebase straight away.
const HINT_KEY = "swayambhu.auth.v1";

export function readHint(): boolean {
  try {
    return localStorage.getItem(HINT_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeHint(signedIn: boolean) {
  try {
    if (signedIn) localStorage.setItem(HINT_KEY, "1");
    else localStorage.removeItem(HINT_KEY);
  } catch {
    // Storage blocked: the only cost is loading Firebase later.
  }
}

export const anonymousViewer: Viewer = { key: "anon", getToken: () => Promise.resolve(null) };
