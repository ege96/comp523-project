import { describe, expect, it } from "vitest";

import { CUE_MAX_CHARS, englishText, formatVttTime, splitCue, toVtt } from "./captions";

describe("captions", () => {
  it("formats WebVTT times as HH:MM:SS.mmm", () => {
    expect(formatVttTime(0)).toBe("00:00:00.000");
    expect(formatVttTime(754_005)).toBe("00:12:34.005");
    expect(formatVttTime(3_723_450)).toBe("01:02:03.450");
    expect(formatVttTime(-5)).toBe("00:00:00.000");
  });

  it("takes the translation, else an original that is itself English", () => {
    const line = { original_text: "Namaste", english_text: null, language: "ne" };
    expect(englishText(line)).toBeNull();
    expect(englishText({ ...line, english_text: "Hello" })).toBe("Hello");
    expect(englishText({ ...line, original_text: "Hello", language: "en" })).toBe("Hello");
    expect(englishText({ ...line, original_text: "Hello", language: "en-GB" })).toBe("Hello");
    expect(englishText({ ...line, language: null })).toBeNull();
  });

  it("builds a caption file, escaping what would break a cue", () => {
    expect(
      toVtt([
        { start_ms: 0, end_ms: 1500, text: "A --> B & <i>" },
        { start_ms: 1500, end_ms: 1500, text: "no length" },
        { start_ms: 2000, end_ms: 3000, text: "   " },
        { start_ms: 3000, end_ms: 4000, text: "one\n\ntwo" },
      ]),
    ).toBe(
      "WEBVTT\n\n" +
        "00:00:00.000 --> 00:00:01.500\nA --&gt; B &amp; &lt;i&gt;\n\n" +
        "00:00:03.000 --> 00:00:04.000\none\ntwo\n",
    );
    expect(toVtt([])).toBe("WEBVTT\n");
  });

  it("splits a long line into short captions that share its time", () => {
    const text =
      "When I was a child my grandmother brought me up the eastern stairs every morning. " +
      "We walked around the stupa three times, turning every prayer wheel, because she said " +
      "the gods were listening most closely then.";
    const cues = splitCue({ start_ms: 10_000, end_ms: 30_000, text: `  ${text}\n` });
    expect(cues.map((c) => c.text)).toEqual([
      "When I was a child my grandmother brought me up the eastern stairs every morning.",
      "We walked around the stupa three times, turning every prayer wheel,",
      "because she said the gods were listening most closely then.",
    ]);
    expect(cues.map((c) => c.text).join(" ")).toBe(text);
    // Back to back across the whole line (durations sum to it), longer text up longer.
    expect(cues[0]?.start_ms).toBe(10_000);
    expect(cues.at(-1)?.end_ms).toBe(30_000);
    const durations = cues.map((c) => c.end_ms - c.start_ms);
    expect(durations.reduce((a, b) => a + b)).toBe(20_000);
    expect(cues.every((c) => c.text.length <= CUE_MAX_CHARS)).toBe(true);
    expect(durations[0]).toBeGreaterThan(durations[2] ?? Infinity);
  });

  it("counts Devanagari by syllable and keeps short or quick lines whole", () => {
    // Under 84 syllables but over 84 code units: one caption.
    const nepali = "स्तूपा ".repeat(14).trim();
    expect(nepali.length).toBeGreaterThan(CUE_MAX_CHARS);
    expect(splitCue({ start_ms: 0, end_ms: 10_000, text: nepali })).toHaveLength(1);
    // Too quick for two captions of at least 1.2 s each.
    const long = "word ".repeat(40).trim();
    expect(splitCue({ start_ms: 0, end_ms: 2000, text: long })).toHaveLength(1);
    expect(splitCue({ start_ms: 0, end_ms: 2400, text: long })).toHaveLength(2);
  });
});
