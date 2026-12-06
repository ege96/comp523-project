import json
import subprocess
import threading
import time
from pathlib import Path

import pytest
from audio_helpers import SPEECH_AND_PAUSES, make_audio

from swayambhu_worker import audio, steps
from swayambhu_worker.audio import AudioError, Span, plan_pieces

# Loud speech over constant background noise (never silent), dipping at 12 s and 27 s.
SPEECH_OVER_NOISE = (
    "0.05*sin(2*PI*90*t)+if(lt(abs(t-12),0.25)+lt(abs(t-27),0.25),0,0.5*sin(2*PI*440*t))"
)


def test_cuts_inside_pauses(tmp_path: Path) -> None:
    source = make_audio(tmp_path / "talk.wav", SPEECH_AND_PAUSES, 40)
    assert audio.duration_ms(source) == 40_000

    levels = audio.loudness(source)
    assert len(levels) == 400
    pieces = plan_pieces(40_000, levels)
    assert (pieces[0].start_ms, pieces[-1].end_ms) == (0, 40_000)
    # Tone for 8 s, silence for 2 s: every cut lands in a silent stretch.
    assert all(piece.end_ms % 10_000 >= 8_000 for piece in pieces[:-1])

    clip = tmp_path / "piece.flac"
    audio.cut(source, pieces[0], clip)
    assert abs(audio.duration_ms(clip) - (pieces[0].end_ms - pieces[0].start_ms)) < 50


def test_cuts_at_dips_when_background_noise_never_stops(tmp_path: Path) -> None:
    source = make_audio(tmp_path / "noisy.wav", SPEECH_OVER_NOISE, 35)
    assert min(audio.loudness(source)) > audio.SILENT_DB  # never silent
    pieces = plan_pieces(35_000, audio.loudness(source))
    cuts = [piece.end_ms for piece in pieces[:-1]]
    assert len(cuts) == 2
    assert abs(cuts[0] - 12_000) <= 200
    assert abs(cuts[1] - 27_000) <= 200


def quiet_at(*frames: int, length: int = 300) -> list[float]:
    return [-60.0 if i in frames else -20.0 for i in range(length)]


def test_plan_picks_the_quietest_moment_in_the_window() -> None:
    assert plan_pieces(30_000, quiet_at(70, 125, 180))[0] == Span(0, 18_050)
    levels = quiet_at(70, 125, 180)
    levels[125] = -90.0
    assert plan_pieces(30_000, levels)[0] == Span(0, 12_550)


def test_plan_ignores_quiet_moments_too_early_to_cut() -> None:
    pieces = plan_pieces(25_000, quiet_at(10, length=250))
    assert pieces[0].end_ms >= 5_000


def test_plan_cuts_at_the_maximum_without_loudness() -> None:
    assert plan_pieces(45_000, []) == [Span(0, 20_000), Span(20_000, 40_000), Span(40_000, 45_000)]


def test_short_recordings_are_one_piece() -> None:
    assert plan_pieces(3_000, []) == [Span(0, 3_000)]
    assert plan_pieces(0, []) == []


def test_playback_copy_of_audio_is_m4a(tmp_path: Path) -> None:
    source = make_audio(tmp_path / "talk.wav", SPEECH_AND_PAUSES, 3)
    made, content_type = audio.make_playback(source, tmp_path / "playback")
    assert (made.name, content_type) == ("playback.m4a", "audio/mp4")
    assert not audio.has_video(made)
    assert abs(audio.duration_ms(made) - 3_000) < 100


def audio_packets_md5(path: Path) -> str:
    return subprocess.run(  # noqa: S603
        ["ffmpeg", "-v", "error", "-i", str(path), "-map", "0:a:0", "-c", "copy",  # noqa: S607
         "-f", "md5", "-"],
        capture_output=True, text=True, check=True,
    ).stdout  # fmt: skip


def encode(source: Path, target: Path, *options: str) -> Path:
    subprocess.run(  # noqa: S603
        ["ffmpeg", "-v", "error", "-y", "-i", str(source), *options, str(target)],  # noqa: S607
        check=True,
    )
    return target


NOISE = "random(0)-0.5|random(1)-0.5"


def test_playback_copy_of_aac_lc_audio_is_not_re_encoded(tmp_path: Path) -> None:
    wav = make_audio(tmp_path / "talk.wav", SPEECH_AND_PAUSES, 3)
    source = encode(wav, tmp_path / "talk.m4a", "-c:a", "aac", "-b:a", "64k")
    made, content_type = audio.make_playback(source, tmp_path / "playback")
    assert (made.name, content_type) == ("playback.m4a", "audio/mp4")
    assert audio_packets_md5(made) == audio_packets_md5(source)


@pytest.mark.parametrize(
    ("name", "options"),
    [("loud.m4a", ("-ar", "48000", "-c:a", "aac", "-b:a", "256k")), ("talk.mp3", ("-b:a", "128k"))],
)
def test_playback_copy_re_encodes_audio_it_cant_copy(
    tmp_path: Path, name: str, options: tuple[str, ...]
) -> None:
    wav = make_audio(tmp_path / "noise.wav", NOISE, 3)
    source = encode(wav, tmp_path / name, *options)
    made, _ = audio.make_playback(source, tmp_path / "playback")
    assert audio_packets_md5(made) != audio_packets_md5(source)
    probe = subprocess.run(  # noqa: S603
        ["ffprobe", "-v", "error", "-show_entries", "stream=codec_name", "-of",  # noqa: S607
         "csv=p=0", str(made)],
        capture_output=True, text=True, check=True,
    )  # fmt: skip
    assert probe.stdout.strip() == "aac"


def samples(path: Path) -> bytes:
    return subprocess.run(  # noqa: S603
        ["ffmpeg", "-v", "error", "-i", str(path), "-f", "s24le", "-"],  # noqa: S607
        capture_output=True,
        check=True,
    ).stdout


@pytest.mark.parametrize("kind", ["stereo.mp3", "video.mkv"])
def test_pieces_cut_from_the_decoded_wav_match_the_original(tmp_path: Path, kind: str) -> None:
    expression = f"{SPEECH_AND_PAUSES}|0.2*sin(2*PI*220*t)*lt(mod(t,10),8)"
    source = make_audio(tmp_path / "stereo.mp3", expression, 45)
    delay_ms = 0
    if kind == "video.mkv":
        delay_ms = 2_000  # the audio starts after the picture does
        source = tmp_path / kind
        subprocess.run(  # noqa: S603
            [  # noqa: S607
                "ffmpeg", "-v", "error", "-y",
                "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=47",
                "-itsoffset", "2", "-i", str(tmp_path / "stereo.mp3"),
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "copy", str(source),
            ],
            check=True,
        )  # fmt: skip

    wav = tmp_path / "audio.wav"
    levels = audio.loudness(source, wav)
    assert levels == audio.loudness(source)
    assert abs(audio.duration_ms(wav) - (45_000 + delay_ms)) < 100

    pieces = plan_pieces(audio.duration_ms(source), levels)
    assert len(pieces) > 2
    for index, piece in enumerate(pieces[:-1]):
        clip, direct = tmp_path / f"{index}.flac", tmp_path / f"direct-{index}.flac"
        audio.cut(wav, piece, clip)
        assert abs(audio.duration_ms(clip) - (piece.end_ms - piece.start_ms)) <= 1
        # A direct cut of the first video piece drops the silence before the audio starts.
        if kind == "stereo.mp3":
            audio.cut(source, piece, direct)
            # Past the first 100 ms: seeking in an MP3 garbles the very start.
            assert samples(clip)[4800:] == samples(direct)[4800:]
    if delay_ms:
        audio.cut(wav, Span(0, 1_900), tmp_path / "lead.flac")
        audio.cut(wav, Span(2_100, 4_000), tmp_path / "speech.flac")
        assert not any(samples(tmp_path / "lead.flac"))
        assert any(samples(tmp_path / "speech.flac"))


def test_playback_copy_of_video_is_mp4_at_most_720p_with_frequent_keyframes(
    tmp_path: Path,
) -> None:
    source = tmp_path / "clip.mkv"
    subprocess.run(  # noqa: S603
        [  # noqa: S607
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "testsrc=size=1920x1080:rate=10:duration=5",
            "-f", "lavfi", "-i", "sine=duration=5", "-shortest", str(source),
        ],
        check=True,
    )  # fmt: skip
    seen: list[int] = []
    made, content_type = audio.make_playback(source, tmp_path / "playback", lambda: seen.append(1))
    assert (made.name, content_type) == ("playback.mp4", "video/mp4")
    probe = subprocess.run(  # noqa: S603
        ["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries",  # noqa: S607
         "stream=height", "-of", "csv=p=0", str(made)],
        capture_output=True, text=True, check=True,
    )  # fmt: skip
    assert probe.stdout.strip() == "720"
    # Seeks land on a keyframe nearby; x264 alone would place only the first one here.
    keyframes = subprocess.run(  # noqa: S603
        ["ffprobe", "-v", "error", "-select_streams", "v", "-skip_frame", "nokey",  # noqa: S607
         "-show_entries", "frame=pts_time", "-of", "csv=p=0", str(made)],
        capture_output=True, text=True, check=True,
    )  # fmt: skip
    times = [round(float(t.strip(","))) for t in keyframes.stdout.split()]
    assert times == [0, 2, 4]


def test_audio_with_cover_art_gets_an_audio_playback_copy(tmp_path: Path) -> None:
    tone = make_audio(tmp_path / "tone.wav", SPEECH_AND_PAUSES, 3)
    cover = tmp_path / "cover.jpg"
    source = tmp_path / "song.m4a"
    ffmpeg = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
    subprocess.run(  # noqa: S603
        [*ffmpeg, "-f", "lavfi", "-i", "color=red:size=64x64", "-frames:v", "1", str(cover)],
        check=True,
    )
    subprocess.run(  # noqa: S603
        [
            *ffmpeg, "-i", str(tone), "-i", str(cover), "-map", "0:a", "-map", "1:v",
            "-c:a", "aac", "-c:v", "mjpeg", "-disposition:v:0", "attached_pic", str(source),
        ],
        check=True,
    )  # fmt: skip
    assert not audio.has_video(source)
    made, content_type = audio.make_playback(source, tmp_path / "playback")
    assert (made.name, content_type) == ("playback.m4a", "audio/mp4")


def test_a_slow_media_command_keeps_the_lease_then_stops_at_the_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(audio, "HEARTBEAT_SECONDS", 0.1)
    beats: list[float] = []
    began = time.monotonic()
    with audio.supervised(lambda: beats.append(1), 0.5), pytest.raises(audio.MediaTimeoutError):
        audio._run(["sleep", "30"])
    assert time.monotonic() - began < 5
    assert len(beats) >= 2


def test_warnings_from_a_readable_file_dont_make_it_unreadable(tmp_path: Path) -> None:
    whole = tmp_path / "whole.ts"
    subprocess.run(  # noqa: S603
        [  # noqa: S607
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=6",
            "-f", "lavfi", "-i", "sine=duration=6", "-c:v", "libx264", "-g", "50",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(whole),
        ],
        check=True,
    )  # fmt: skip
    data = whole.read_bytes()
    source = tmp_path / "cut.ts"  # starts mid-GOP, at a packet boundary
    source.write_bytes(data[len(data) // 10 // 188 * 188 :])
    probe = subprocess.run(  # noqa: S603
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", str(source)],  # noqa: S607
        capture_output=True, text=True, check=True,
    )  # fmt: skip
    assert probe.stderr  # the case under test: warnings, yet success
    assert audio.duration_ms(source) > 3_000
    assert audio.has_video(source)


def test_playback_copy_of_odd_sized_video_has_even_sides(tmp_path: Path) -> None:
    source = tmp_path / "odd.mkv"
    subprocess.run(  # noqa: S603
        [  # noqa: S607
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "testsrc=size=641x479:rate=10:duration=1,format=yuv444p",
            "-c:v", "ffv1", str(source),
        ],
        check=True,
    )  # fmt: skip
    made, _ = audio.make_playback(source, tmp_path / "playback")
    probe = subprocess.run(  # noqa: S603
        ["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries",  # noqa: S607
         "stream=width,height,pix_fmt", "-of", "csv=p=0", str(made)],
        capture_output=True, text=True, check=True,
    )  # fmt: skip
    width, height, pix_fmt = probe.stdout.strip().split(",")
    assert (int(height), int(width) % 2, pix_fmt) == (478, 0, "yuv420p")


@pytest.mark.parametrize("script", ["kill -9 $$", "echo 'x: No space left on device' >&2; exit 1"])
def test_a_killed_command_or_a_full_disk_is_not_blamed_on_the_file(script: str) -> None:
    with pytest.raises(audio.TransientMediaError):
        audio._run(["sh", "-c", script])


def test_media_commands_in_pool_threads_stay_supervised(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(audio, "HEARTBEAT_SECONDS", 0.1)
    beats: list[int] = []

    def slow(_: int) -> None:
        with pytest.raises(audio.MediaTimeoutError):
            audio._run(["sleep", "30"])

    with audio.supervised(lambda: beats.append(threading.get_ident()), 0.5):
        began = time.monotonic()
        list(steps._in_order(slow, range(2), 2))
    assert time.monotonic() - began < 5
    assert beats and threading.get_ident() not in beats


def test_unreadable_audio_is_an_audio_error(tmp_path: Path) -> None:
    junk = tmp_path / "junk.mp3"
    junk.write_bytes(b"not audio")
    with pytest.raises(AudioError):
        audio.duration_ms(junk)
    with pytest.raises(AudioError):
        audio.loudness(junk)


@pytest.mark.parametrize("bit_rate", ["N/A", None])
def test_aac_without_a_known_bit_rate_is_re_encoded(
    monkeypatch: pytest.MonkeyPatch, bit_rate: str | None
) -> None:
    stream = {"codec_name": "aac", "profile": "LC"}
    if bit_rate is not None:
        stream["bit_rate"] = bit_rate
    monkeypatch.setattr(audio, "_run", lambda *_a, **_k: json.dumps({"streams": [stream]}))
    assert not audio._can_copy_audio(Path("x.m4a"))
