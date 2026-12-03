/** One caption: a transcript line's time span and text. */
export type Cue = { start_ms: number; end_ms: number; text: string };

/** WebVTT timestamp: HH:MM:SS.mmm. */
export function formatVttTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor(total / 60_000) % 60;
  const seconds = Math.floor(total / 1000) % 60;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}.${pad(total % 1000, 3)}`;
}

// Cue text may not hold "-->", a bare "&" or "<" (WebVTT §4.2.2), nor a blank line, which
// would end the cue early.
function escapeCueText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n\s*\r?\n/g, "\n")
    .trim();
}

/** A WebVTT file from transcript lines; lines with no text or no length are left out. */
export function toVtt(cues: Cue[]): string {
  const blocks = cues
    .map((c) => ({ ...c, text: escapeCueText(c.text) }))
    .filter((c) => c.text !== "" && c.end_ms > c.start_ms)
    .map((c) => `${formatVttTime(c.start_ms)} --> ${formatVttTime(c.end_ms)}\n${c.text}`);
  return ["WEBVTT", ...blocks].join("\n\n") + "\n";
}

/** The most a caption shows at once: about two rows on a phone-width video. */
export const CUE_MAX_CHARS = 84;
/** The least time a caption stays up, so a fast talker's line doesn't flash past. */
export const CUE_MIN_MS = 1200;

const SENTENCE_END = /[.?!\u0964\u0965]["'\u2019\u201d)]*$/; // . ? ! । ॥
const CLAUSE_END = /[,;:\u2013\u2014]$/;

const graphemes = new Intl.Segmenter();
/** Length as a reader sees it: a Devanagari syllable with its marks counts once. */
function visibleLength(text: string): number {
  return Array.from(graphemes.segment(text)).length;
}

/**
 * A transcript line as short captions. The text is cut at word gaps into the fewest pieces of
 * at most CUE_MAX_CHARS (fewer if the line is too short for each to stay CUE_MIN_MS),
 * preferring the ends of sentences, then clauses. Transcripts are timed per line only, so
 * each piece gets a share of the line's time in proportion to its length: an estimate.
 */
export function splitCue(cue: Cue): Cue[] {
  const words = cue.text.trim().split(/\s+/).filter(Boolean);
  const text = words.join(" ");
  const total = visibleLength(text);
  const span = cue.end_ms - cue.start_ms;
  const pieces = Math.min(Math.ceil(total / CUE_MAX_CHARS), Math.floor(span / CUE_MIN_MS));
  if (pieces <= 1) return [{ ...cue, text }];

  // Where each word gap falls, in visible characters from the start.
  const gaps: { at: number; after: string }[] = [];
  let at = 0;
  for (const word of words.slice(0, -1)) {
    at += visibleLength(word) + 1;
    gaps.push({ at, after: word });
  }
  const size = total / pieces;
  const cuts: number[] = []; // word counts before each cut
  let from = 0;
  for (let i = 1; i < pieces; i++) {
    const ideal = i * size;
    let best = -1;
    let bestScore = Infinity;
    gaps.forEach((gap, g) => {
      if (gap.at <= from) return;
      const bonus = SENTENCE_END.test(gap.after) ? 0.4 : CLAUSE_END.test(gap.after) ? 0.2 : 0;
      const score = Math.abs(gap.at - ideal) / size - bonus;
      if (score < bestScore) {
        bestScore = score;
        best = g;
      }
    });
    if (best < 0) break;
    cuts.push(best + 1);
    from = gaps[best]?.at ?? from;
  }

  const texts = [0, ...cuts].map((start, i) => words.slice(start, cuts[i]).join(" "));
  const lengths = texts.map(visibleLength);
  const sum = lengths.reduce((a, b) => a + b, 0);
  let done = 0;
  return texts.map((piece, i) => {
    const start = cue.start_ms + Math.round((span * done) / sum);
    done += lengths[i] ?? 0;
    const end = cue.start_ms + Math.round((span * done) / sum);
    return { start_ms: start, end_ms: end, text: piece };
  });
}

/** The text of a transcript line that carries what it says in English. */
export type EnglishSource = {
  original_text: string;
  english_text: string | null;
  language: string | null;
};

/** A line's English: its translation, or the original if it's English speech, else null. */
export function englishText(line: EnglishSource): string | null {
  if (line.english_text !== null) return line.english_text;
  return line.language?.toLowerCase().split("-")[0] === "en" ? line.original_text : null;
}
