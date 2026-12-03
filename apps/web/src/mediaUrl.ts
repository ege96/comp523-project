import { useState } from "react";

import type { InterviewDetail } from "./api/schemas";

type Media = InterviewDetail["media"];

/** The file a signed media link points at, without its expiry and signature. */
function fileOf(url: string): string {
  return url.split("?", 1)[0] ?? url;
}

/**
 * Keeps the first signed link for a file until `renew()` (after playback fails): each refetch
 * brings a new link, and a new `src` would restart the player.
 */
export function usePinnedMediaUrl(media: Media | undefined): {
  src: string | undefined;
  renew: () => void;
} {
  const latest = media?.url;
  const [pinned, setPinned] = useState(latest);
  const [renewing, setRenewing] = useState(false);
  // Adjusting state during render: React's pattern for state derived from props.
  if (latest !== undefined && latest !== pinned) {
    const otherFile = pinned === undefined || fileOf(pinned) !== fileOf(latest);
    if (otherFile || renewing) {
      setPinned(latest);
      setRenewing(false);
    }
  }
  return {
    src: latest === undefined ? undefined : pinned,
    renew: () => {
      setRenewing(true);
    },
  };
}
