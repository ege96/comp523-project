import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Collapse from "@mui/material/Collapse";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import Paper from "@mui/material/Paper";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import { useForm } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type SubmitEvent,
} from "react";

import { ApiError } from "../api/client";
import type { AdminSegment } from "../api/schemas";
import { useAuth } from "../auth/useAuth";
import { PlayIcon, StopIcon } from "../components/icons";
import { formatClock } from "../format";
import { tokens } from "../theme";
import { adminQueries, useEditSegment, useRetranslate } from "./api";
import { FindReplacePanel, type Search } from "./FindReplacePanel";
import {
  countMatchingLines,
  currentText,
  isEnglishSpeech,
  matcher,
  previewReplace,
  splitMatches,
  type EditorInterview as Interview,
} from "./findReplace";
import { buildEdit, rebase, storedText, type LineDraft, type LineText } from "./segmentEdit";
import { useSegmentPlayer } from "./useSegmentPlayer";

type Player = ReturnType<typeof useSegmentPlayer>;
/** Where to go after a line closes: stay put, or open the next line. */
type Move = "next" | null;
type Highlight = { field: "original" | "english"; re: RegExp };

/** What a row can ask of the editor. One object for the editor's lifetime. */
type LineActions = {
  register: (seq: number, el: HTMLLIElement | null) => void;
  toggle: Player["toggle"];
  playFrom: (ms: number) => void;
  open: (seq: number) => void;
  setDraft: (seq: number, draft: LineDraft | null) => void;
  seqAfter: (seq: number) => number | null;
  close: (seq: number, saved: boolean, next: number | null) => void;
};

const LEAVE_WITH_DRAFTS = "Leave this page? Lines you changed but didn't save will be lost.";

/** Which lines the editor shows. */
export type LineFilter = "all" | "corrected" | "missing";

function isCorrected(line: AdminSegment): boolean {
  return line.original_edited !== null || line.english_edited !== null;
}

/** A line that should have English but has none (Nepal Bhasa often ends up here). */
function isMissingEnglish(line: AdminSegment, interview: Interview): boolean {
  return (
    !isEnglishSpeech(line, interview) && (line.english_edited ?? line.english_machine) === null
  );
}

/** The line the recording is at, or null before anything has played. */
function lineAt(items: AdminSegment[], ms: number | null): AdminSegment | null {
  if (ms === null) return null;
  let found: AdminSegment | null = null;
  for (const line of items) {
    if (line.start_ms > ms) break;
    found = line;
  }
  return found && ms < found.end_ms + 1_000 ? found : null;
}

const JUMP_STEP_MS = 5 * 60_000;

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

/**
 * Line-by-line correction of the transcript and its English, following the recording. Machine
 * text is never overwritten, so "Use machine text" undoes any edit.
 */
export function TranscriptEditor({ interview }: { interview: Interview }) {
  const { viewer } = useAuth();
  const { data, isPending, isError } = useQuery({
    ...adminQueries.transcript(viewer, interview.id),
    enabled: viewer.ready,
  });
  const [editing, setEditing] = useState<number | null>(null);
  // Unsaved text per line survives switching lines, filters and replaces; Cancel discards it.
  const [drafts, setDrafts] = useState<ReadonlyMap<number, LineDraft>>(new Map());
  useBlocker({
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname && !window.confirm(LEAVE_WITH_DRAFTS),
    enableBeforeUnload: drafts.size > 0,
    disabled: drafts.size === 0,
  });
  // The line whose Edit button gets focus back once its form closes.
  const refocus = useRef<number | null>(null);
  const [saved, setSaved] = useState(false);
  const [search, setSearch] = useState<Search | null>(null);
  const [finding, setFinding] = useState(false);
  const [filter, setFilter] = useState<LineFilter>("all");
  const [follow, setFollow] = useState(true);
  const player = useSegmentPlayer(interview);
  const lineRefs = useRef(new Map<number, HTMLLIElement>());
  const scroller = useRef<HTMLDivElement>(null);
  const isVideo = interview.media?.content_type.startsWith("video/") ?? false;

  const items = data?.items ?? [];
  const re = useMemo(
    () => (finding && search ? matcher(search.find, search.matchCase) : null),
    [finding, search],
  );
  const highlight = useMemo(
    () => (search && re ? { field: search.field, re } : null),
    [search, re],
  );
  const matches = search ? countMatchingLines(items, search.field, re, interview) : 0;
  const corrected = items.filter(isCorrected).length;
  const missing = items.filter((line) => isMissingEnglish(line, interview)).length;
  const shown =
    filter === "corrected"
      ? items.filter(isCorrected)
      : filter === "missing"
        ? items.filter((line) => isMissingEnglish(line, interview))
        : items;
  const current = lineAt(items, player.currentMs);
  const lastEnd = items.at(-1)?.end_ms ?? 0;
  const jumps = Array.from(
    { length: Math.floor(lastEnd / JUMP_STEP_MS) + 1 },
    (_, i) => i * JUMP_STEP_MS,
  );

  // Scrolls the transcript box only, never the page, so the player stays where it is.
  const scrollTo = (seq: number) => {
    const box = scroller.current;
    const line = lineRefs.current.get(seq);
    if (!box || !line) return;
    const top = line.offsetTop - box.clientHeight / 2 + line.clientHeight / 2;
    if (typeof box.scrollTo === "function")
      box.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    else box.scrollTop = top;
  };

  // Follow the recording: keep the line playing in view, unless a line is open for editing.
  const currentSeq = current?.seq ?? null;
  useEffect(() => {
    if (follow && !player.paused && editing === null && currentSeq !== null) scrollTo(currentSeq);
  }, [currentSeq, follow, player.paused, editing]);

  // Back to the line's Edit button after Save or Cancel, so the keyboard keeps its place.
  useEffect(() => {
    const seq = refocus.current;
    if (editing !== null || seq === null) return;
    refocus.current = null;
    lineRefs.current.get(seq)?.querySelector<HTMLButtonElement>("button[data-edit]")?.focus();
  }, [editing]);

  // Rows are memoised, so their actions never change and read the latest values from here.
  const latest = useRef({ player, shown });
  useLayoutEffect(() => {
    latest.current = { player, shown };
  });
  const [actions] = useState<LineActions>(() => {
    const setDraft = (seq: number, draft: LineDraft | null) => {
      setDrafts((all) => {
        const next = new Map(all);
        if (draft) next.set(seq, draft);
        else next.delete(seq);
        return next;
      });
    };
    return {
      register: (seq, el) => {
        if (el) lineRefs.current.set(seq, el);
        else lineRefs.current.delete(seq);
      },
      toggle: (line) => {
        latest.current.player.toggle(line);
      },
      playFrom: (ms) => {
        latest.current.player.seek(ms, true);
      },
      open: (seq) => {
        setEditing(seq);
        setSaved(false);
      },
      setDraft,
      seqAfter: (seq) => {
        const lines = latest.current.shown;
        return lines[lines.findIndex((line) => line.seq === seq) + 1]?.seq ?? null;
      },
      close: (seq, didSave, next) => {
        if (didSave) setSaved(true);
        setDraft(seq, null);
        if (next === null) refocus.current = seq;
        // A late save must not close a line opened after it.
        setEditing((open) => (open === seq ? next : open));
      },
    };
  });

  const jump = (ms: number) => {
    player.seek(ms, !player.paused);
    const first = shown.find((line) => line.end_ms > ms);
    if (first) scrollTo(first.seq);
  };

  const toolbar =
    items.length > 0 ? (
      <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap", alignItems: "center" }}>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={filter}
          onChange={(_e, next: LineFilter | null) => {
            // An open line stays open (with its draft) while it is still shown.
            if (next) setFilter(next);
          }}
          aria-label="Show lines"
        >
          <ToggleButton value="all">All {items.length}</ToggleButton>
          <ToggleButton value="corrected">Corrected {corrected}</ToggleButton>
          {missing > 0 ? <ToggleButton value="missing">No English {missing}</ToggleButton> : null}
        </ToggleButtonGroup>
        <Button
          size="small"
          variant={finding ? "contained" : "outlined"}
          aria-expanded={finding}
          aria-controls="find-replace"
          onClick={() => {
            setFinding((f) => !f);
          }}
        >
          Find and replace
        </Button>
        {interview.media ? (
          <>
            <Button
              size="small"
              variant="outlined"
              disabled={current === null}
              onClick={() => {
                if (!current) return;
                player.stop();
                setFilter("all");
                actions.open(current.seq);
                scrollTo(current.seq);
              }}
            >
              Edit the line playing
            </Button>
            <FormControlLabel
              control={
                <Switch
                  size="small"
                  checked={follow}
                  onChange={(e) => {
                    setFollow(e.target.checked);
                  }}
                />
              }
              label="Follow the recording"
              slotProps={{ typography: { variant: "body2" } }}
              sx={{ ml: { sm: "auto" }, mr: 0 }}
            />
          </>
        ) : null}
      </Stack>
    ) : null;

  const jumpTo =
    items.length > 0 && jumps.length > 1 ? (
      <Stack
        component="nav"
        aria-label="Jump to a time"
        direction="row"
        spacing={0.5}
        useFlexGap
        sx={{ flexWrap: "wrap", alignItems: "center" }}
      >
        <Typography variant="caption" color="text.secondary" sx={{ pr: 0.5 }}>
          Jump to
        </Typography>
        {jumps.map((ms) => {
          const here =
            player.currentMs !== null &&
            player.currentMs >= ms &&
            player.currentMs < ms + JUMP_STEP_MS;
          return (
            <Button
              key={ms}
              size="small"
              variant={here ? "contained" : "text"}
              aria-current={here ? "time" : undefined}
              onClick={() => {
                jump(ms);
              }}
              sx={{ minWidth: 0, minHeight: 28, px: 1, fontVariantNumeric: "tabular-nums" }}
            >
              {formatClock(ms)}
            </Button>
          );
        })}
      </Stack>
    ) : null;

  const lines =
    isError && !data ? (
      <Alert severity="error">The transcript couldn&apos;t be loaded.</Alert>
    ) : isPending ? (
      <Skeleton variant="rounded" height={240} />
    ) : items.length === 0 ? (
      <Typography color="text.secondary" sx={{ p: 2 }}>
        There&apos;s no transcript yet. Lines appear here once transcription has finished.
      </Typography>
    ) : shown.length === 0 ? (
      <Typography color="text.secondary" sx={{ p: 2 }}>
        {filter === "corrected" ? "No lines have been corrected yet." : "Every line has English."}
      </Typography>
    ) : (
      <Box component="ol" sx={{ listStyle: "none", m: 0, p: 0 }}>
        {shown.map((line) => {
          const text = highlight && currentText(line, highlight.field, interview);
          return (
            <EditorLine
              key={line.seq}
              interview={interview}
              line={line}
              current={current?.seq === line.seq}
              playing={player.playing === line.seq}
              editing={editing === line.seq}
              draft={drafts.get(line.seq)}
              highlight={highlight && text && text.search(highlight.re) !== -1 ? highlight : null}
              actions={actions}
            />
          );
        })}
      </Box>
    );

  return (
    <Paper component="section" aria-labelledby="transcript-title" sx={{ p: { xs: 2, sm: 3 } }}>
      <Stack spacing={2}>
        <Stack spacing={0.5}>
          <Typography id="transcript-title" variant="h3" component="h2">
            Transcript
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ maxWidth: "75ch" }}>
            Play the recording and follow along. When a line is wrong, press “Edit the line playing”
            or click the line. Enter saves, Alt+Enter saves and opens the next line. The machine
            text is kept, so any line can go back to it.
          </Typography>
        </Stack>
        {toolbar}
        <Collapse in={finding} id="find-replace" unmountOnExit>
          <FindReplacePanel
            interviewId={interview.id}
            matches={matches}
            preview={(next, replacement) =>
              previewReplace(
                items,
                next.field,
                matcher(next.find, next.matchCase),
                replacement,
                interview,
              )
            }
            onSearch={setSearch}
            onReplaced={() => {
              // Close an untouched open line so it shows the replaced text.
              if (editing !== null && !drafts.has(editing)) setEditing(null);
            }}
          />
        </Collapse>
        {saved ? (
          <Typography variant="body2" color="success.main" role="status">
            Saved. Search finds the corrected words within a minute.
          </Typography>
        ) : null}
        {/* Unmounted at zero, so a later batch of edits starts with a fresh button. */}
        {data?.items.some((line) => line.english_stale) ? (
          <StaleEnglish interviewId={interview.id} lines={data.items} />
        ) : null}

        <Box
          sx={{
            display: "grid",
            gap: { xs: 2, md: 3 },
            gridTemplateColumns: {
              xs: "minmax(0, 1fr)",
              // Video gets about half the width; audio only needs room for its controls.
              md: interview.media
                ? isVideo
                  ? "minmax(0, 5fr) minmax(0, 6fr)"
                  : "280px minmax(0, 1fr)"
                : "minmax(0, 1fr)",
            },
            alignItems: "start",
          }}
        >
          {interview.media ? (
            <Stack spacing={1.5}>
              <Box
                component={isVideo ? "video" : "audio"}
                controls
                playsInline
                aria-label="Recording"
                {...player.audioProps}
                sx={{
                  width: 1,
                  display: "block",
                  borderRadius: 1,
                  ...(isVideo
                    ? { bgcolor: "#000", aspectRatio: "auto 16 / 9", maxHeight: "70vh" }
                    : { height: 40 }),
                }}
              />
              {jumpTo}
            </Stack>
          ) : null}
          {/* The lines scroll inside this box, so the recording stays beside them. */}
          <Box
            ref={scroller}
            tabIndex={0}
            role="region"
            aria-label="Transcript lines"
            sx={{
              position: "relative",
              maxHeight: { xs: "65vh", md: "72vh" },
              overflowY: "auto",
              overscrollBehavior: "contain",
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
              bgcolor: "background.paper",
            }}
          >
            {lines}
          </Box>
        </Box>
      </Stack>
    </Paper>
  );
}

/** Memoised: a keystroke or playback tick must not re-render thousands of lines. */
const EditorLine = memo(function EditorLine({
  interview,
  line,
  current,
  playing,
  editing,
  draft,
  highlight,
  actions,
}: {
  interview: Interview;
  line: AdminSegment;
  current: boolean;
  playing: boolean;
  editing: boolean;
  draft: LineDraft | undefined;
  highlight: Highlight | null;
  actions: LineActions;
}) {
  return (
    <Box
      component="li"
      ref={(el: HTMLLIElement | null) => {
        actions.register(line.seq, el);
      }}
      sx={{
        px: { xs: 0.5, sm: 1 },
        py: 1,
        borderBottom: 1,
        borderColor: "divider",
        "&:last-of-type": { borderBottom: 0 },
      }}
    >
      {editing ? (
        <LineForm
          interview={interview}
          line={line}
          playing={playing}
          draft={draft}
          actions={actions}
        />
      ) : (
        <LineView
          interview={interview}
          line={line}
          playing={playing}
          current={current}
          highlight={highlight}
          draft={draft !== undefined}
          actions={actions}
        />
      )}
    </Box>
  );
});

/** The line's time; plays the recording straight through from there. */
function Timestamp({
  interview,
  line,
  actions,
}: {
  interview: Interview;
  line: AdminSegment;
  actions: LineActions;
}) {
  const clock = formatClock(line.start_ms);
  if (!interview.media)
    return (
      <Typography
        variant="body2"
        color="text.secondary"
        sx={{ fontVariantNumeric: "tabular-nums", minWidth: 56, pt: 0.75 }}
      >
        {clock}
      </Typography>
    );
  return (
    <Button
      size="small"
      onClick={() => {
        actions.playFrom(line.start_ms);
      }}
      aria-label={`Play from ${clock}`}
      sx={{ minWidth: 56, px: 0.5, fontVariantNumeric: "tabular-nums", fontWeight: 400 }}
    >
      {clock}
    </Button>
  );
}

/** Plays just this line's audio, or stops it. Hidden when there's no recording to play yet. */
function PlayLine({
  interview,
  line,
  playing,
  actions,
}: {
  interview: Interview;
  line: AdminSegment;
  playing: boolean;
  actions: LineActions;
}) {
  if (!interview.media) return null;
  const clock = formatClock(line.start_ms);
  return (
    <IconButton
      size="small"
      color="primary"
      onClick={() => {
        actions.toggle(line);
      }}
      aria-label={playing ? `Stop line at ${clock}` : `Play line at ${clock}`}
      aria-pressed={playing}
    >
      {playing ? <StopIcon fontSize="small" /> : <PlayIcon fontSize="small" />}
    </IconButton>
  );
}

function Highlighted({ text, re }: { text: string; re: RegExp | null }) {
  return splitMatches(text, re).map((part, i) =>
    part.match ? (
      <Box component="mark" key={i} sx={{ bgcolor: "warning.light", color: "inherit" }}>
        {part.text}
      </Box>
    ) : (
      part.text
    ),
  );
}

function LineView({
  interview,
  line,
  playing,
  current,
  highlight,
  draft,
  actions,
}: {
  interview: Interview;
  line: AdminSegment;
  playing: boolean;
  current: boolean;
  highlight: Highlight | null;
  draft: boolean;
  actions: LineActions;
}) {
  const english = line.english_edited ?? line.english_machine;
  const edited = line.original_edited !== null || line.english_edited !== null;
  const onEdit = () => {
    actions.open(line.seq);
  };
  const reFor = (field: "original" | "english") =>
    highlight?.field === field ? highlight.re : null;
  return (
    <Box
      sx={{
        ...lineGrid,
        gridTemplateAreas: {
          xs: '"play time . edit" "text text text text"',
          sm: '"play time text edit"',
        },
        borderRadius: 1,
        bgcolor: playing || current ? tokens.hereTint : undefined,
        boxShadow: current ? `inset 3px 0 0 ${tokens.here}` : undefined,
      }}
      aria-current={current ? "time" : undefined}
    >
      <Box sx={{ gridArea: "play" }}>
        <PlayLine interview={interview} line={line} playing={playing} actions={actions} />
      </Box>
      <Box sx={{ gridArea: "time" }}>
        <Timestamp interview={interview} line={line} actions={actions} />
      </Box>
      <Stack
        spacing={0.5}
        // Clicking the text opens the line; selecting text to copy it doesn't.
        onClick={() => {
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed) return;
          onEdit();
        }}
        sx={{
          gridArea: "text",
          minWidth: 0,
          py: 0.75,
          px: 1,
          borderRadius: 1,
          cursor: "text",
          "&:hover": { bgcolor: "action.hover" },
        }}
      >
        <Typography sx={{ overflowWrap: "anywhere" }} lang={line.language ?? undefined}>
          <Highlighted
            text={line.original_edited ?? line.original_machine}
            re={reFor("original")}
          />
        </Typography>
        {isEnglishSpeech(line, interview) ? null : (
          <Typography
            variant="body2"
            color="text.secondary"
            lang={english === null ? undefined : "en"}
            sx={{ overflowWrap: "anywhere", fontStyle: english === null ? "italic" : undefined }}
          >
            {english === null ? (
              "No English translation"
            ) : (
              <Highlighted text={english} re={reFor("english")} />
            )}
          </Typography>
        )}
        {line.english_edit_stale ? (
          <Typography variant="caption" color="warning.main">
            The original changed after this English was edited. Open the line to check the English.
          </Typography>
        ) : line.english_stale ? (
          <Typography variant="caption" color="text.secondary">
            English update pending
          </Typography>
        ) : null}
        {edited ? (
          <Typography variant="caption" color="text.secondary">
            {line.edited_by ? `Corrected by ${line.edited_by}` : "Corrected"}
          </Typography>
        ) : null}
        {draft ? (
          <Typography variant="caption" color="warning.main">
            Unsaved changes. Open the line to save or cancel them.
          </Typography>
        ) : null}
      </Stack>
      <Button
        size="small"
        data-edit
        onClick={onEdit}
        aria-label={`Edit line at ${formatClock(line.start_ms)}`}
        sx={{ gridArea: "edit" }}
      >
        Edit
      </Button>
    </Box>
  );
}

// Play, time, text and Edit in a row; on phones the text gets its own full-width row.
const lineGrid = {
  display: "grid",
  gridTemplateColumns: "auto auto minmax(0, 1fr) auto",
  columnGap: 1,
  alignItems: "start",
} as const;

function saveErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 409)
    return "This interview is being transcribed again, which replaces every line. Try again once that has finished.";
  return "Couldn't save the line. Try again.";
}

function LineForm({
  interview,
  line,
  playing,
  draft,
  actions,
}: {
  interview: Interview;
  line: AdminSegment;
  playing: boolean;
  draft: LineDraft | undefined;
  actions: LineActions;
}) {
  const save = useEditSegment(interview.id);
  const englishSpeech = isEnglishSpeech(line, interview);
  // Set by the key that submitted the form, so a save can go on to the next line.
  const move = useRef<Move>(null);
  const cancel = () => {
    actions.close(line.seq, false, null);
  };
  const stored = storedText(line);
  const { original: storedOriginal, english: storedEnglish } = stored;
  // Each box's starting text. A box still equal to it isn't sent, and follows the stored text.
  const [opened] = useState(() => rebase(draft, stored));
  const base = useRef<LineText>(opened.base);
  // A flagged English edit is confirmed only when the admin says it was checked.
  const [englishChecked, setEnglishChecked] = useState(false);
  const askToCheck = !englishSpeech && line.english_edit_stale;
  const form = useForm({
    defaultValues: opened.value,
    onSubmit: async ({ value }) => {
      const edit = buildEdit(
        line,
        { value, base: base.current },
        { confirmEnglish: askToCheck && englishChecked },
      );
      // Read before saving: the save can take this line out of the filtered list.
      const after = actions.seqAfter(line.seq);
      const done = (didSave: boolean) => {
        actions.close(line.seq, didSave, move.current === "next" ? after : null);
      };
      if (edit === null) {
        done(false);
        return;
      }
      try {
        await save.mutateAsync({ seq: line.seq, edit });
        done(true);
      } catch {
        // Shown below from save.error; the form stays open with what was typed.
      }
    },
  });
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void form.handleSubmit();
  };
  const submitAndMove = (to: Move) => {
    move.current = to;
    void form.handleSubmit();
  };
  // Keeps typed text in the parent, so it survives this form closing without a save.
  const change = (name: keyof LineText, value: string) => {
    const next = { ...form.state.values, [name]: value };
    const from = base.current;
    actions.setDraft(
      line.seq,
      next.original === from.original && next.english === from.english
        ? null
        : { value: next, base: from },
    );
  };
  // The stored line changed while open (a replacement, a refresh): boxes left alone show it.
  useEffect(() => {
    const now: LineText = { original: storedOriginal, english: storedEnglish };
    for (const name of ["original", "english"] as const) {
      const from = base.current[name];
      if (from !== now[name] && form.getFieldValue(name) === from) {
        base.current = { ...base.current, [name]: now[name] };
        form.setFieldValue(name, now[name]);
      }
    }
  }, [form, storedOriginal, storedEnglish]);

  // Enter saves (Shift+Enter starts a new line in the text), Alt+Enter saves and opens the
  // next line, Escape cancels, and Alt+P plays or stops the line's audio. Tab moves between
  // the boxes and buttons as it does everywhere else.
  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    const target = event.target as HTMLElement;
    if (target.tagName !== "TEXTAREA") return;
    // Typing with an input method (common for Devanagari) uses Enter to pick a word.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && event.altKey && !event.shiftKey) {
      event.preventDefault();
      submitAndMove("next");
    } else if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey) {
      event.preventDefault();
      submitAndMove(null);
    } else if (event.key === "Escape" && !save.isPending) {
      event.preventDefault();
      cancel();
    } else if (event.altKey && event.code === "KeyP") {
      event.preventDefault();
      actions.toggle(line);
    }
  };
  const clock = formatClock(line.start_ms);

  return (
    <Box
      component="form"
      noValidate
      onSubmit={submit}
      onKeyDown={onKeyDown}
      sx={{
        ...lineGrid,
        gridTemplateAreas: {
          xs: '"play time . ." "text text text text"',
          sm: '"play time text ."',
        },
        rowGap: 1,
      }}
      aria-label={`Edit line at ${clock}`}
    >
      <Box sx={{ gridArea: "play" }}>
        <PlayLine interview={interview} line={line} playing={playing} actions={actions} />
      </Box>
      <Box sx={{ gridArea: "time" }}>
        <Timestamp interview={interview} line={line} actions={actions} />
      </Box>
      <Stack spacing={1.5} sx={{ gridArea: "text", minWidth: 0, pt: { sm: 0.5 } }}>
        <form.Field
          name="original"
          validators={{
            onChange: ({ value }) =>
              value.trim() ? undefined : "The original text can't be empty.",
          }}
        >
          {(field) => (
            <MachineAware
              name="original"
              label="Original"
              machine={line.original_machine}
              value={field.state.value}
              error={field.state.meta.errors[0]}
              lang={line.language}
              onChange={(value) => {
                field.handleChange(value);
                change("original", value);
              }}
              autoFocus
            />
          )}
        </form.Field>
        {englishSpeech ? null : (
          <form.Field
            name="english"
            validators={{
              onChange: ({ value }) =>
                !value.trim() && line.english_machine !== null
                  ? "The English can't be empty. Use the machine text to undo your edit."
                  : undefined,
            }}
          >
            {(field) => (
              <MachineAware
                name="english"
                label="English"
                machine={line.english_machine}
                value={field.state.value}
                error={field.state.meta.errors[0]}
                lang="en"
                onChange={(value) => {
                  field.handleChange(value);
                  change("english", value);
                }}
              />
            )}
          </form.Field>
        )}
        {askToCheck ? (
          <FormControlLabel
            control={
              <Checkbox
                checked={englishChecked}
                onChange={(e) => {
                  setEnglishChecked(e.target.checked);
                }}
              />
            }
            label="The English still matches the changed original"
          />
        ) : null}
        {save.isError ? (
          <Typography variant="body2" color="error" role="alert">
            {saveErrorMessage(save.error)}
          </Typography>
        ) : null}
        <form.Subscribe selector={(s) => s.canSubmit}>
          {(canSubmit) => (
            <Stack
              direction="row"
              spacing={1}
              useFlexGap
              sx={{
                alignItems: "center",
                flexWrap: "wrap",
                "& .MuiButton-root": { flexShrink: 0, whiteSpace: "nowrap" },
              }}
            >
              <Button type="submit" variant="contained" disabled={!canSubmit || save.isPending}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              <Button
                variant="outlined"
                disabled={!canSubmit || save.isPending}
                onClick={() => {
                  submitAndMove("next");
                }}
              >
                Save &amp; next
              </Button>
              <Button onClick={cancel} disabled={save.isPending}>
                Cancel
              </Button>
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ display: { xs: "none", md: "block" }, flex: "1 1 16rem" }}
              >
                Enter saves · Alt+Enter saves and goes on · Esc cancels
                {interview.media ? " · Alt+P plays the line" : ""}
              </Typography>
            </Stack>
          )}
        </form.Subscribe>
      </Stack>
    </Box>
  );
}

/** A text box that shows the machine text under it whenever the value differs from it. */
function MachineAware({
  name,
  label,
  machine,
  value,
  error,
  lang,
  onChange,
  autoFocus = false,
}: {
  name: string;
  label: string;
  machine: string | null;
  value: string;
  error: string | undefined;
  /** The text's language, for screen readers and spell checking; null when unknown. */
  lang: string | null;
  onChange: (value: string) => void;
  autoFocus?: boolean;
}) {
  const differs = machine !== null && value.trim() !== machine;
  return (
    <Stack spacing={0.5}>
      <TextField
        name={name}
        label={label}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
        multiline
        minRows={1}
        fullWidth
        autoFocus={autoFocus}
        // Start typing at the end of the line, where corrections usually go.
        onFocus={(e) => {
          const box = e.target as HTMLTextAreaElement;
          box.setSelectionRange(box.value.length, box.value.length);
        }}
        error={Boolean(error)}
        helperText={error ?? (machine === null ? "No machine text for this line." : undefined)}
        slotProps={{ htmlInput: { lang: lang ?? undefined } }}
      />
      {differs ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: "baseline" }}>
          <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
            Machine: <span lang={lang ?? undefined}>{machine}</span>
          </Typography>
          <Button
            size="small"
            onClick={() => {
              onChange(machine);
            }}
            aria-label={`Use machine text for ${label}`}
          >
            Use machine text
          </Button>
        </Stack>
      ) : null}
    </Stack>
  );
}

/** How many lines' English is out of date, with a way to refresh it without waiting. */
function StaleEnglish({ interviewId, lines }: { interviewId: string; lines: AdminSegment[] }) {
  const retranslate = useRetranslate(interviewId);
  const stale = lines.filter((line) => line.english_stale).length;
  return (
    <Alert
      severity="info"
      action={
        <Button
          color="inherit"
          size="small"
          disabled={retranslate.isPending || retranslate.isSuccess}
          onClick={() => {
            retranslate.mutate();
          }}
        >
          Update English now
        </Button>
      }
    >
      {retranslate.isSuccess
        ? "Updating the English now. It appears here in a moment."
        : `The English of ${stale === 1 ? "1 line is" : `${String(stale)} lines are`} out of date because the original changed. It updates on its own a few minutes after the last edit.`}
      {retranslate.isError ? (
        <Typography variant="body2" color="error" role="alert">
          {retranslate.error instanceof ApiError && retranslate.error.status === 409
            ? "This interview is being transcribed again. Try once that has finished."
            : "Couldn't start the update. Try again."}
        </Typography>
      ) : null}
    </Alert>
  );
}
