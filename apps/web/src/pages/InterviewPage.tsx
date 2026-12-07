import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ButtonBase from "@mui/material/ButtonBase";
import Container from "@mui/material/Container";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogTitle from "@mui/material/DialogTitle";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useLocation, useRouterState } from "@tanstack/react-router";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { ApiError, interviewQueries } from "../api/client";
import type { InterviewDetail, Segment } from "../api/schemas";
import { useAuth } from "../auth/useAuth";
import { englishText, splitCue, toVtt } from "../captions";
import { ArrowBackIcon, CheckIcon, EditIcon, LinkIcon, SearchIcon } from "../components/icons";
import { InterviewChips } from "../components/InterviewChips";
import { LinePair } from "../components/LinePair";
import { ButtonLink, TextLink } from "../components/links";
import { formatClock, formatRecordedOn } from "../format";
import { visuallyHidden } from "../components/visuallyHidden";
import { usePinnedMediaUrl } from "../mediaUrl";
import { searchOrigin } from "../searchOrigin";
import { theme, tokens } from "../theme";
import { finder, hasMatch, splitMatches } from "../transcriptFind";

const route = getRouteApi("/interviews/$interviewId");

const NO_SEGMENTS: Segment[] = [];

export function InterviewPage() {
  const { interviewId } = route.useParams();
  // Set when opened from a search result or a shared link: start there, point out that line.
  const { t } = route.useSearch();
  const navigate = route.useNavigate();
  // The results this was opened from, for "Back to results"; none on a direct visit.
  const origin = searchOrigin(useLocation());
  const { viewer, state: auth } = useAuth();
  const isAdmin = auth.status === "signedIn" && auth.role === "admin";
  // Both requests start together rather than one waiting on the other.
  const interview = useQuery({
    ...interviewQueries.detail(viewer, interviewId),
    enabled: viewer.ready,
  });
  const segments = useQuery({
    ...interviewQueries.segments(viewer, interviewId),
    enabled: viewer.ready,
  });
  const player = useRef<HTMLMediaElement>(null);
  // The line playing; null until played or moved. Ticks within a line don't re-render.
  const [playing, setPlaying] = useState<{ seq: number | undefined; ms: number } | null>(null);
  // Fixed at open, so a later ?t= doesn't reload the recording.
  const [startMs] = useState(t);
  const [mediaFailed, setMediaFailed] = useState(false);
  // Phones pin the audio player above the transcript; the find bar pins just below it.
  const [pinHeight, setPinHeight] = useState(0);
  const measurePin = useCallback((el: HTMLElement | null) => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      setPinHeight(el.offsetHeight);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, []);
  // A video's aspect ratio once loaded; upright videos are sized by height.
  const [shape, setShape] = useState<number | null>(null);
  // Wide screens: the transcript scrolls in its own panel beside the recording.
  const wide = useMediaQuery(theme.breakpoints.up("md"));
  const panel = useRef<HTMLElement>(null);
  // Phones: once the video scrolls away, the copy-link button floats at the bottom.
  const [playerInView, setPlayerInView] = useState(true);
  const watchPlayer = useCallback((el: HTMLElement | null) => {
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry) setPlayerInView(entry.isIntersecting);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, []);

  // Where "back" goes: the results this was opened from, or else every interview.
  const back = (
    <TextLink
      {...(origin ? { to: "/search", search: origin } : { to: "/interviews" })}
      underline="hover"
      sx={{ display: "inline-flex", alignItems: "center", gap: 0.5 }}
    >
      <ArrowBackIcon fontSize="small" aria-hidden />
      {origin ? "Back to results" : "All interviews"}
    </TextLink>
  );

  // A 404 (Private or deleted) replaces the page even after it loaded; other failures keep it.
  const missing =
    interview.isError && interview.error instanceof ApiError && interview.error.status === 404;
  if (interview.isError && (missing || interview.data === undefined)) {
    return (
      <Container sx={{ py: 6 }}>
        <Stack spacing={2} sx={{ alignItems: "flex-start" }}>
          {back}
          <Alert severity={missing ? "info" : "error"} sx={{ alignSelf: "stretch" }}>
            {missing
              ? "This interview isn't available. It may have been removed or made private."
              : "This interview couldn't be loaded. Please try again."}
          </Alert>
        </Stack>
      </Container>
    );
  }
  if (interview.isPending) {
    return (
      <Container sx={{ py: 6 }}>
        <Skeleton variant="text" width="60%" height={64} />
        <Skeleton variant="rectangular" height={320} />
      </Container>
    );
  }

  // A line's time: the URL points at it (replacing, not adding history), and the recording
  // plays from there when there is one.
  const goToLine = (ms: number) => {
    void navigate({ search: { t: ms }, replace: true });
    const el = player.current;
    if (!el) return;
    el.currentTime = ms / 1000;
    el.play().catch((error: unknown) => {
      // The browser may refuse to autoplay, or a later click interrupts this one; seeking
      // still worked. Anything else means the recording itself can't play.
      const benign =
        error instanceof DOMException &&
        (error.name === "NotAllowedError" || error.name === "AbortError");
      if (!benign || el.error) setMediaFailed(true);
    });
  };
  const media = interview.data.media;
  const video = media?.content_type.startsWith("video/") ?? false;
  // Only an audio player pins on phones: a pinned video, or a notice, would cover the text.
  const pinned = media !== null && !video;
  const portrait = video && shape !== null && shape < 1;
  const lines = segments.data?.items ?? NO_SEGMENTS;
  const lineAt = (ms: number) => lines.find((s) => ms >= s.start_ms && ms < s.end_ms);
  // The player's position in whole seconds, but not before the playing line's start.
  const linkMs = () => {
    const el = player.current;
    const ms =
      el && el.readyState > HTMLMediaElement.HAVE_NOTHING
        ? Math.round(el.currentTime * 1000)
        : (playing?.ms ?? t ?? 0);
    return Math.max(Math.floor(ms / 1000) * 1000, lineAt(ms)?.start_ms ?? 0);
  };

  return (
    <Container maxWidth="xl" sx={{ pt: { xs: 2, md: 4 } }}>
      <Stack
        direction="row"
        spacing={2}
        useFlexGap
        sx={{
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          mb: { xs: 1.5, md: 2 },
        }}
      >
        {back}
        {/* Admins reading the public page can jump straight to fixing it. */}
        {isAdmin ? (
          <ButtonLink
            to="/admin/interviews/$interviewId"
            params={{ interviewId }}
            variant="outlined"
            size="small"
            startIcon={<EditIcon aria-hidden />}
          >
            Edit in Upload &amp; review
          </ButtonLink>
        ) : null}
      </Stack>
      <Stack spacing={1} sx={{ mb: { xs: 2, md: 4 }, maxWidth: "48rem" }}>
        <Typography
          variant="h1"
          sx={{ fontSize: { xs: "1.75rem", md: "2.25rem" }, textWrap: "balance" }}
        >
          {interview.data.title}
        </Typography>
        <Typography color="text.secondary">{summaryLine(interview.data)}</Typography>
        <InterviewChips interview={interview.data} />
      </Stack>
      {/* Phones: one column; an audio player pins, a video doesn't (it would cover the text).
          Wide screens: the transcript scrolls in its own panel beside the recording. */}
      <Box
        sx={{
          display: { xs: "block", md: "grid" },
          columnGap: { md: 4, lg: 6 },
          // Wide video: three fifths. Upright video: its drawn width. Audio: a slim column.
          gridTemplateColumns: portrait
            ? `minmax(20rem, calc(${VIDEO_HEIGHT_WIDE} * ${String(shape)} + 26px)) minmax(0, 1fr)`
            : video
              ? "minmax(0, 3fr) minmax(0, 2fr)"
              : "minmax(0, 20rem) minmax(0, 1fr)",
          alignItems: "start",
        }}
      >
        <Box
          component="aside"
          aria-label="Recording"
          sx={{ display: { xs: "contents", md: "block" } }}
        >
          <Box
            ref={pinned ? measurePin : watchPlayer}
            sx={{
              position: { xs: pinned ? "sticky" : "static", md: "static" },
              top: 0,
              zIndex: 2,
              mx: { xs: -2, sm: -3, md: 0 },
            }}
          >
            <Player
              interview={interview.data}
              segments={lines}
              startMs={startMs}
              ref={player}
              onTime={(ms) => {
                const seq = lineAt(ms)?.seq;
                setPlaying((prev) =>
                  prev && seq !== undefined && prev.seq === seq ? prev : { seq, ms },
                );
              }}
              shape={shape}
              onShape={setShape}
              failed={mediaFailed}
              onFailed={() => {
                setMediaFailed(true);
              }}
              onRetry={async () => {
                // A fresh signed media link comes with the interview.
                await interview.refetch();
                setMediaFailed(false);
              }}
            />
            {pinned ? <CopyTimeLink at={linkMs} look="bar" /> : null}
          </Box>
          {pinned ? null : (
            <CopyTimeLink at={linkMs} look={video && !wide && !playerInView ? "float" : "inline"} />
          )}
          <Box sx={{ mt: { xs: 3, md: 4 }, mb: { xs: 4, md: 0 } }}>
            <AboutRecording interview={interview.data} />
          </Box>
        </Box>
        <Box
          component="section"
          ref={panel}
          aria-labelledby="transcript"
          // Its own scroll area on wide screens, so keyboard users can scroll it too.
          tabIndex={wide ? 0 : undefined}
          sx={{
            minWidth: 0,
            position: { md: "sticky" },
            top: { md: 24 },
            maxHeight: { md: "calc(100dvh - 48px)" },
            overflowY: { md: "auto" },
            pr: { md: 1.5 },
            "&:focus-visible": { outline: `2px solid ${tokens.plate}`, outlineOffset: 2 },
          }}
        >
          <Typography
            variant="overline"
            component="h2"
            id="transcript"
            sx={{ display: "block", borderBottom: 1, borderColor: "divider", pb: 0.5 }}
          >
            Transcript
          </Typography>
          {interview.isError ? (
            <Alert
              severity="warning"
              sx={{ mt: 2 }}
              action={
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => {
                    void interview.refetch();
                  }}
                >
                  Try again
                </Button>
              }
            >
              The recording link couldn&apos;t be refreshed. The transcript below is still here.
            </Alert>
          ) : null}
          {segments.isError && segments.data === undefined ? (
            <Alert severity="error" sx={{ mt: 2 }}>
              The transcript couldn&apos;t be loaded.
            </Alert>
          ) : segments.data === undefined ? (
            <Skeleton variant="rectangular" height={240} sx={{ mt: 2 }} />
          ) : (
            <Transcript
              segments={segments.data.items}
              translation={interview.data.translation_status}
              onSeek={goToLine}
              canPlay={media !== null}
              highlightMs={t}
              playing={playing === null ? null : { seq: playing.seq }}
              stickyTop={pinned ? pinHeight : 0}
              scrollRoot={wide ? panel : null}
            />
          )}
        </Box>
      </Box>
    </Container>
  );
}

function summaryLine(interview: InterviewDetail): string {
  const recorded = formatRecordedOn(interview);
  return [
    interview.interviewee ?? "Unknown interviewee",
    interview.primary_language?.name,
    recorded ? `Recorded ${recorded}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function Player({
  interview,
  segments,
  startMs,
  ref,
  onTime,
  shape,
  onShape,
  failed,
  onFailed,
  onRetry,
}: {
  interview: InterviewDetail;
  segments: Segment[];
  startMs: number | undefined;
  ref: React.Ref<HTMLMediaElement>;
  onTime: (ms: number) => void;
  /** The video's width over its height, once known. */
  shape: number | null;
  onShape: (shape: number) => void;
  failed: boolean;
  onFailed: () => void;
  onRetry: () => Promise<void>;
}) {
  const media = interview.media;
  const link = usePinnedMediaUrl(media ?? undefined);
  const video = media?.content_type.startsWith("video/") ?? false;
  const language = interview.primary_language?.code;
  // Where playback last was, so a retry picks up there.
  const lastMs = useRef(startMs);
  const [resumeMs, setResumeMs] = useState<number | undefined>(undefined);
  // Bumped on each retry so the media element starts over, even with the same link.
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const captions = useMemo(
    () => (video ? captionTracks(segments, language) : []),
    [video, segments, language],
  );
  if (!media) {
    return (
      <Alert severity="info">
        {interview.status === "processing"
          ? "The recording is still being prepared for playback."
          : "The recording isn't available to play."}
      </Alert>
    );
  }
  // A media fragment (#t=seconds) makes the browser start there, with no effect to run.
  const from = resumeMs ?? startMs;
  const url = link.src ?? media.url;
  const src = from === undefined ? url : `${url}#t=${String(from / 1000)}`;
  const report = (e: React.SyntheticEvent<HTMLMediaElement>) => {
    const ms = Math.round(e.currentTarget.currentTime * 1000);
    lastMs.current = ms;
    onTime(ms);
  };
  // Media links are signed and expire; a retry switches to the fresh one the refetch brings.
  const props = {
    ref,
    src,
    controls: true,
    preload: "metadata",
    // Only while playing: loading the media also fires a time update at 0.
    onTimeUpdate: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      if (!e.currentTarget.paused) report(e);
    },
    // From the start of a seek, so the marker follows the playhead at once.
    onSeeking: report,
    onSeeked: report,
    onLoadedMetadata: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      const el = e.currentTarget;
      if (el instanceof HTMLVideoElement && el.videoWidth > 0 && el.videoHeight > 0) {
        onShape(el.videoWidth / el.videoHeight);
      }
    },
    onError: onFailed,
  } as const;
  return (
    <Box
      sx={{
        bgcolor: tokens.paper,
        p: { xs: 1, md: 1.5 },
        borderBottom: { xs: 1, md: 0 },
        border: { md: 1 },
        borderColor: { xs: "divider", md: "divider" },
        borderRadius: { md: 1 },
      }}
    >
      {failed ? (
        <Alert
          severity="error"
          sx={{ mb: 1 }}
          action={
            <Button
              color="inherit"
              size="small"
              loading={retrying}
              onClick={() => {
                setRetrying(true);
                setResumeMs(lastMs.current);
                link.renew();
                void onRetry().finally(() => {
                  setRetrying(false);
                  setAttempt((n) => n + 1);
                });
              }}
            >
              Retry playback
            </Button>
          }
        >
          The recording couldn&apos;t be played.
        </Alert>
      ) : null}
      {video ? (
        <Box
          component="video"
          key={attempt}
          {...props}
          playsInline
          sx={{
            display: "block",
            // The file's own shape once it loads, 16:9 until then so the page doesn't jump.
            aspectRatio: shape === null ? "auto 16 / 9" : String(shape),
            bgcolor: "black",
            ...(shape !== null && shape < 1
              ? {
                  // Upright: as tall as there's room for, centred, no black bars.
                  height: { xs: "65svh", md: VIDEO_HEIGHT_WIDE },
                  width: "auto",
                  maxWidth: "100%",
                  mx: "auto",
                }
              : {
                  width: "100%",
                  // Leaves room on screen for the copy-link button and the transcript.
                  maxHeight: { xs: "70svh", md: VIDEO_HEIGHT_WIDE },
                }),
          }}
        >
          {captions.map((track) => (
            <CaptionTrack key={track.label} {...track} />
          ))}
        </Box>
      ) : (
        <Box
          component="audio"
          key={attempt}
          {...props}
          sx={{ display: "block", width: "100%", height: 44 }}
        />
      )}
    </Box>
  );
}

/** The most height a video takes on a wide screen: the screen less the page's top and the
 * copy-link button below it. */
const VIDEO_HEIGHT_WIDE = "calc(100dvh - 11rem)";

type Caption = { label: string; srcLang: string; vtt: string; isDefault: boolean };

// Video captions from the transcript: the original (default) and English where there is some.
// Each track splits its own lines into short captions, since the two languages differ in length.
function captionTracks(segments: Segment[], language: string | undefined): Caption[] {
  if (segments.length === 0) return [];
  const original: Caption = {
    label: "Original (machine transcript)",
    srcLang: language ?? segments[0]?.language ?? "und",
    vtt: toVtt(segments.flatMap((s) => splitCue({ ...s, text: s.original_text }))),
    isDefault: true,
  };
  if (segments.every((s) => s.english_text === null)) return [original];
  const english = segments.flatMap((s) => {
    const text = englishText(s);
    return text === null ? [] : splitCue({ ...s, text });
  });
  return [
    original,
    {
      label: "English (machine translation)",
      srcLang: "en",
      vtt: toVtt(english),
      isDefault: false,
    },
  ];
}

function CaptionTrack({ label, srcLang, vtt, isDefault }: Caption) {
  const ref = useRef<HTMLTrackElement>(null);
  // The file lives at a blob: URL (allowed by media-src), freed when the track goes.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const url = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
    el.src = url;
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [vtt]);
  return <track ref={ref} kind="captions" label={label} srcLang={srcLang} default={isDefault} />;
}

/** How long "Link copied" shows before the button reads as before. */
const COPIED_MS = 2000;

/**
 * "bar": under a pinned audio player (phones). "inline": under the recording. "float": a small
 * button at the bottom of a phone screen once the video is scrolled away.
 */
function CopyTimeLink({
  at,
  look,
}: {
  /** The time to link to, read when the button is pressed. */
  at: () => number;
  look: "bar" | "inline" | "float";
}) {
  const { pathname } = useLocation();
  const [state, setState] = useState<"idle" | "copied">("idle");
  // Read out by screen readers only; the button shows the same thing.
  const [announce, setAnnounce] = useState("");
  const timer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    [],
  );
  // Shown, selected, when the browser won't let the page copy, so it can be copied by hand.
  const [manual, setManual] = useState<{ href: string; ms: number } | null>(null);
  const copy = async () => {
    const ms = at();
    const href = new URL(`${pathname}?t=${String(ms)}`, window.location.origin).href;
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(href);
    } catch {
      // Some browsers and embedded views refuse the clipboard API (or have none, off HTTPS).
      setManual({ href, ms });
      setState("idle");
      setAnnounce("");
      return;
    }
    setManual(null);
    setState("copied");
    setAnnounce(`Link to ${formatClock(ms)} copied`);
    timer.current = window.setTimeout(() => {
      setState("idle");
    }, COPIED_MS);
  };
  const isCopied = state === "copied";
  return (
    <Box
      sx={[
        look === "bar" && {
          bgcolor: "background.default",
          borderBottom: { xs: 1, md: 0 },
          borderColor: "divider",
          px: { xs: 1.5, sm: 2.5, md: 0 },
          pt: { md: 1 },
        },
        // Keeps the button's room in the page while it floats, so nothing jumps.
        look !== "bar" && { mt: 1, minHeight: 32 },
      ]}
    >
      <Box
        sx={[
          { display: "flex", alignItems: "center", flexWrap: "wrap", columnGap: 1.5 },
          look === "float" && {
            position: "fixed",
            left: "50%",
            transform: "translateX(-50%)",
            bottom: "calc(16px + env(safe-area-inset-bottom))",
            zIndex: theme.zIndex.speedDial,
            bgcolor: tokens.paper,
            border: 1,
            borderColor: "divider",
            borderRadius: 999,
            boxShadow: 3,
            px: 0.5,
            py: 0.25,
          },
        ]}
      >
        <Button
          size="small"
          startIcon={isCopied ? <CheckIcon aria-hidden /> : <LinkIcon aria-hidden />}
          onClick={() => {
            void copy();
          }}
          sx={look === "float" ? { borderRadius: 999 } : undefined}
        >
          {isCopied ? "Link copied" : "Copy link to this time"}
        </Button>
      </Box>
      {/* A dialog shows the whole link and isn't pinned over the transcript on phones. */}
      <Dialog
        open={manual !== null}
        onClose={() => {
          setManual(null);
        }}
        fullWidth
        maxWidth="xs"
        aria-labelledby="copy-link-title"
        aria-describedby="copy-link-help"
      >
        <DialogTitle id="copy-link-title">
          Link to {manual === null ? "" : formatClock(manual.ms)}
        </DialogTitle>
        <DialogContent>
          <DialogContentText id="copy-link-help" sx={{ mb: 2 }}>
            Your browser didn&apos;t let this page copy the link. Copy it from here.
          </DialogContentText>
          <TextField
            // Selected as it appears, ready to copy; the whole link wraps into view.
            autoFocus
            value={manual?.href ?? ""}
            fullWidth
            multiline
            onFocus={(e) => {
              e.target.select();
            }}
            slotProps={{ htmlInput: { readOnly: true, spellCheck: false, "aria-label": "Link" } }}
            sx={{ "& textarea": { wordBreak: "break-all" } }}
          />
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => {
              setManual(null);
            }}
          >
            Done
          </Button>
        </DialogActions>
      </Dialog>
      <Box component="span" aria-live="polite" sx={visuallyHidden}>
        {announce}
      </Box>
    </Box>
  );
}

function AboutRecording({ interview }: { interview: InterviewDetail }) {
  const rows: [string, string | null][] = [
    ["Interviewee", interview.interviewee],
    ["Interviewer", interview.interviewer],
    ["Location", interview.location],
    ["Languages", interview.languages.map((l) => l.name).join(", ") || null],
    ["Length", interview.duration_ms === null ? null : formatClock(interview.duration_ms)],
  ];
  return (
    <Stack spacing={1.5}>
      <Typography
        variant="overline"
        component="h2"
        sx={{ borderBottom: 1, borderColor: "divider", pb: 0.5 }}
      >
        About this interview
      </Typography>
      {interview.description ? (
        <Typography variant="body2">{interview.description}</Typography>
      ) : null}
      <Box
        component="dl"
        sx={{
          display: "grid",
          gridTemplateColumns: "max-content 1fr",
          columnGap: 2,
          rowGap: 0.75,
          m: 0,
          typography: "body2",
        }}
      >
        {rows.map(([label, value]) =>
          value ? (
            <Box key={label} sx={{ display: "contents" }}>
              <Box component="dt" sx={{ color: "text.secondary" }}>
                {label}
              </Box>
              <Box component="dd" sx={{ m: 0 }}>
                {value}
              </Box>
            </Box>
          ) : null,
        )}
      </Box>
      {interview.consent_note ? (
        <Typography variant="body2" color="text.secondary">
          {interview.consent_note}
        </Typography>
      ) : null}
      {interview.status_detail ? <Alert severity="info">{interview.status_detail}</Alert> : null}
    </Stack>
  );
}

const translationMissing = {
  not_needed: "This interview is in English.",
  pending: "The English translation is still being made.",
  failed: "An English translation isn't available for this interview.",
  done: null,
} as const;

type View = "both" | "original" | "english";

// Full names where there is room; at 320px all three must still fit.
const TAB_LABELS = {
  wide: { both: "Original + English", original: "Original", english: "English translation" },
  narrow: { both: "Both", original: "Original", english: "English" },
} as const;

const FIND_SCOPE = {
  both: "Searches the original and the English",
  original: "Searches the original text shown",
  english: "Searches the English text shown (the original where a line has none)",
} as const;

// Which halves of a line a view shows (as LinePair does).
const shows = (s: Segment, view: View) => ({
  original: view !== "english" || englishText(s) === null,
  english:
    view === "english" ? englishText(s) !== null : view === "both" && s.english_text !== null,
});

// The text a view shows for a line (the original where an English view has none).
const texts = (s: Segment, view: View): string[] =>
  view === "english"
    ? [englishText(s) ?? s.original_text]
    : view === "original" || s.english_text === null
      ? [s.original_text]
      : [s.original_text, s.english_text];

// The lines whose shown text contains the query.
const matchingSeqs = (segments: Segment[], query: string, view: View): number[] => {
  const re = finder(query);
  return segments.filter((s) => texts(s, view).some((x) => hasMatch(x, re))).map((s) => s.seq);
};

/** Memoised: playback moving to the next line must not re-render the whole transcript. */
const TranscriptLine = memo(function TranscriptLine({
  s,
  here,
  isCurrent,
  tab,
  re,
  canPlay,
  stickyTop,
  onSeek,
  register,
}: {
  s: Segment;
  here: boolean;
  isCurrent: boolean;
  tab: View;
  /** The find pattern, only on lines it matches. */
  re: RegExp | null;
  canPlay: boolean;
  stickyTop: number;
  onSeek: (ms: number) => void;
  register: (seq: number, el: HTMLElement | null) => void;
}) {
  const clock = formatClock(s.start_ms);
  const mark = (text: string) =>
    splitMatches(text, re).map((part, i) =>
      part.match ? <mark key={i}>{part.text}</mark> : part.text,
    );
  return (
    <Box
      component="li"
      ref={(el: HTMLElement | null) => {
        register(s.seq, el);
      }}
      aria-current={here ? "true" : undefined}
      sx={{
        display: "grid",
        gridTemplateColumns: "4.25rem minmax(0, 1fr)",
        columnGap: { xs: 1.5, sm: 2 },
        py: 1.5,
        px: 1,
        mx: -1,
        bgcolor: here ? tokens.hereTint : undefined,
        borderBottom: 1,
        borderColor: "divider",
        outline: isCurrent ? `2px solid ${tokens.plate}` : undefined,
        outlineOffset: -2,
        // Clears the pinned find bar (and on phones the pinned player).
        scrollMarginTop: { xs: stickyTop + 140, md: 110 },
        // Lets the browser skip laying out lines that are off screen.
        contentVisibility: "auto",
        containIntrinsicSize: "auto 4rem",
      }}
    >
      <ButtonBase
        onClick={() => {
          onSeek(s.start_ms);
        }}
        aria-label={canPlay ? `Play from ${clock}` : `Select the line at ${clock}`}
        sx={{
          alignSelf: "start",
          justifySelf: "start",
          mt: "3px",
          px: 0.75,
          py: 0.25,
          borderRadius: 1,
          fontWeight: 600,
          fontSize: "0.9375rem",
          fontVariantNumeric: "tabular-nums",
          color: here ? tokens.onPlate : tokens.plate,
          bgcolor: here ? tokens.here : "transparent",
          transition: "background-color 160ms ease-out, color 160ms ease-out",
          "&:hover": { bgcolor: here ? tokens.here : tokens.groundAlt },
          "&.Mui-focusVisible": {
            outline: `2px solid ${tokens.plate}`,
            outlineOffset: 2,
          },
        }}
      >
        {clock}
      </ButtonBase>
      <Box sx={{ minWidth: 0 }}>
        <LinePair
          original={s.original_text}
          english={s.english_text}
          lang={s.language}
          show={tab}
          renderText={mark}
          originalNotes={s.original_edited ? ["Corrected"] : []}
          englishNotes={s.english_edited ? ["Corrected"] : []}
        />
      </Box>
    </Box>
  );
});

function Transcript({
  segments,
  translation,
  onSeek,
  canPlay,
  highlightMs,
  playing,
  stickyTop,
  scrollRoot,
}: {
  segments: Segment[];
  translation: InterviewDetail["translation_status"];
  onSeek: (ms: number) => void;
  /** False when there's no recording: a line's time then only points at the line. */
  canPlay: boolean;
  highlightMs: number | undefined;
  /** The line playing, once the recording has played. */
  playing: { seq: number | undefined } | null;
  /** On phones, how far below the top of the screen the find bar pins (the audio player). */
  stickyTop: number;
  /** The panel the transcript scrolls in on wide screens; null where the page scrolls. */
  scrollRoot: React.RefObject<HTMLElement | null> | null;
}) {
  // Both languages side by side when there's a translation.
  const [tab, setTab] = useState<View>(translation === "done" ? "both" : "original");
  const [query, setQuery] = useState("");
  // Which of the matching lines is the current one.
  const [current, setCurrent] = useState(0);
  const wide = useMediaQuery(theme.breakpoints.up("sm"));
  const labels = TAB_LABELS[wide ? "wide" : "narrow"];
  const scrolled = useRef(false);
  const lineRefs = useRef(new Map<number, HTMLElement>());
  const lastPlaying = useRef<number | null>(null);
  const matches = useMemo(() => matchingSeqs(segments, query, tab), [segments, query, tab]);
  const matched = useMemo(() => new Set(matches), [matches]);
  const re = useMemo(() => finder(query), [query]);
  const latestSeek = useRef(onSeek);
  useLayoutEffect(() => {
    latestSeek.current = onSeek;
  });
  const seek = useCallback((ms: number) => {
    latestSeek.current(ms);
  }, []);
  const register = useCallback((seq: number, el: HTMLElement | null) => {
    if (el) lineRefs.current.set(seq, el);
    else lineRefs.current.delete(seq);
  }, []);
  // "You are here": the playing line once the recording plays, else the line opened at.
  const hereSeq = playing
    ? playing.seq
    : highlightMs === undefined
      ? undefined
      : segments.find((s) => highlightMs >= s.start_ms && highlightMs < s.end_ms)?.seq;
  // The router sets the scroll position after a page's first render, so scroll after that.
  const settled = useRouterState({ select: (s) => s.status === "idle" });
  const [mountedFirst] = useState(() => !settled);
  // Brings the highlighted line into view once.
  const scrollToHighlight = (el: HTMLElement) => {
    if (scrolled.current || !settled) return;
    scrolled.current = true;
    // A position the router restored (Back, reload) wins.
    if (mountedFirst && window.scrollY > 0) return;
    el.scrollIntoView({ block: "center" });
  };
  // Follow playback only if the previous playing line is still on screen.
  const followPlayback = (seq: number, el: HTMLElement) => {
    if (playing === null || lastPlaying.current === seq) return;
    const previous =
      lastPlaying.current === null ? null : lineRefs.current.get(lastPlaying.current);
    lastPlaying.current = seq;
    if (!previous) return;
    const box = previous.getBoundingClientRect();
    const view = scrollRoot?.current?.getBoundingClientRect() ?? {
      top: 0,
      bottom: window.innerHeight,
    };
    if (box.bottom > view.top && box.top < view.bottom) el.scrollIntoView({ block: "nearest" });
  };
  // An effect, not a row ref: an unchanged row doesn't render, so its ref doesn't run.
  useLayoutEffect(() => {
    if (hereSeq === undefined) return;
    const el = lineRefs.current.get(hereSeq);
    if (!el) return;
    if (playing === null) scrollToHighlight(el);
    followPlayback(hereSeq, el);
  });
  if (segments.length === 0) {
    return (
      <Typography color="text.secondary" sx={{ mt: 2 }}>
        No transcript yet.
      </Typography>
    );
  }
  const someEnglish = segments.some((s) => s.english_text !== null);
  // With no English at all, the English view explains why rather than repeating the original.
  const englishNote =
    tab === "english" && !segments.some((s) => englishText(s) !== null)
      ? translationMissing[translation]
      : null;
  // English for some lines while the rest is still coming, or failed.
  const partialEnglish =
    tab !== "original" && someEnglish && (translation === "pending" || translation === "failed");
  const corrected = (s: Segment) => {
    const shown = shows(s, tab);
    return (shown.original && s.original_edited) || (shown.english && s.english_edited);
  };
  const anyCorrected = segments.some(corrected);

  const currentSeq = matches[Math.min(current, matches.length - 1)];
  // Scrolls in the handler: every line is already on the page.
  const goTo = (seqs: number[], index: number) => {
    const wrapped = seqs.length ? (index + seqs.length) % seqs.length : 0;
    setCurrent(wrapped);
    const seq = seqs[wrapped];
    if (seq !== undefined) lineRefs.current.get(seq)?.scrollIntoView({ block: "center" });
  };

  const views: View[] = [
    ...(translation === "done" || someEnglish ? (["both"] as const) : []),
    "original",
    "english",
  ];

  return (
    <>
      <Tabs
        value={tab}
        onChange={(_, value: View) => {
          setTab(value);
          goTo(matchingSeqs(segments, query, value), 0);
        }}
        aria-label="Transcript language"
        variant="scrollable"
        scrollButtons="auto"
        allowScrollButtonsMobile
        sx={{ mb: 2, borderBottom: 1, borderColor: "divider" }}
      >
        {views.map((view) => (
          <Tab
            key={view}
            value={view}
            label={labels[view]}
            id={`transcript-tab-${view}`}
            aria-controls="transcript-panel"
          />
        ))}
      </Tabs>
      <div role="tabpanel" id="transcript-panel" aria-labelledby={`transcript-tab-${tab}`}>
        {englishNote ? (
          <Typography color="text.secondary">{englishNote}</Typography>
        ) : (
          <>
            {/* There's no manual review step, so every transcript carries this note. */}
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2, maxWidth: "65ch" }}>
              {partialEnglish ? "English is available for some lines only. " : null}
              {tab === "original" ? "Transcribed" : "Transcribed and translated"} by machine, so it
              may contain errors.
              {anyCorrected
                ? " Lines marked “Corrected” were fixed by the archive team."
                : null}{" "}
              <TextLink to="/about" hash="machine-transcripts" color="inherit">
                Learn more
              </TextLink>
            </Typography>
            <Stack
              direction="row"
              spacing={1}
              role="search"
              aria-label="Find in transcript"
              sx={{
                mb: 1,
                pt: 1.5,
                pb: 1,
                borderBottom: 1,
                borderColor: "divider",
                alignItems: "center",
                flexWrap: "wrap",
                rowGap: 1,
                // Pinned on every screen, so typing never scrolls the field out of view.
                position: "sticky",
                top: { xs: stickyTop, md: 0 },
                zIndex: 1,
                bgcolor: "background.default",
              }}
            >
              <TextField
                size="small"
                label="Find in transcript"
                helperText={FIND_SCOPE[tab]}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  goTo(matchingSeqs(segments, e.target.value, tab), 0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    goTo(matches, current + (e.shiftKey ? -1 : 1));
                  } else if (e.key === "Escape") {
                    setQuery("");
                  }
                }}
                slotProps={{
                  input: { startAdornment: <SearchIcon fontSize="small" sx={{ mr: 1 }} /> },
                  htmlInput: { type: "search" },
                  formHelperText: { sx: { mx: 0 } },
                }}
                sx={{ flex: "1 1 14rem" }}
              />
              {re ? (
                <>
                  <Typography
                    variant="body2"
                    color="text.secondary"
                    role="status"
                    sx={{ minWidth: "7rem" }}
                  >
                    {matches.length
                      ? `${String(Math.min(current, matches.length - 1) + 1)} of ${String(matches.length)} lines`
                      : "No lines match"}
                  </Typography>
                  <Button
                    size="small"
                    disabled={matches.length < 2}
                    onClick={() => {
                      goTo(matches, current - 1);
                    }}
                  >
                    Previous
                  </Button>
                  <Button
                    size="small"
                    disabled={matches.length < 2}
                    onClick={() => {
                      goTo(matches, current + 1);
                    }}
                  >
                    Next
                  </Button>
                </>
              ) : null}
            </Stack>
            <Box component="ol" sx={{ listStyle: "none", p: 0, m: 0 }}>
              {segments.map((s) => (
                <TranscriptLine
                  key={s.seq}
                  s={s}
                  here={s.seq === hereSeq}
                  isCurrent={s.seq === currentSeq}
                  tab={tab}
                  re={matched.has(s.seq) ? re : null}
                  canPlay={canPlay}
                  stickyTop={stickyTop}
                  onSeek={seek}
                  register={register}
                />
              ))}
            </Box>
          </>
        )}
      </div>
    </>
  );
}
