import hashlib
import random
import unicodedata

from swayambhu_core.models import SegmentRow
from swayambhu_core.text import english_edit_is_stale, english_is_stale, translation_fingerprint


def test_fingerprint_ignores_case_spacing_and_punctuation() -> None:
    assert translation_fingerprint("स्वयम्भू, बिहान।") == translation_fingerprint("स्वयम्भू  बिहान ।")
    assert translation_fingerprint("The Stupa!") == translation_fingerprint("the stupa")
    assert translation_fingerprint("स्वयम्भू बिहान") != translation_fingerprint("स्वयम्भू साँझ")


def line(**values: object) -> SegmentRow:
    return SegmentRow(original_machine="पहिलो कुरा", english_machine="First thing", **values)


def test_english_is_stale_only_when_the_originals_words_changed() -> None:
    assert not english_is_stale(line())  # made before the hash existed: from the machine text
    assert not english_is_stale(line(original_edited="पहिलो, कुरा।"))
    assert english_is_stale(line(original_edited="दोस्रो कुरा"))
    made_from_edit = translation_fingerprint("दोस्रो कुरा")
    assert not english_is_stale(
        line(original_edited="दोस्रो कुरा", english_source_hash=made_from_edit)
    )
    assert not english_is_stale(SegmentRow(original_machine="x", original_edited="y"))


def test_an_english_edit_needs_checking_once_the_original_changes_after_it() -> None:
    edited = line(english_edited="The first thing")
    assert not english_edit_is_stale(edited)
    edited.original_edited = "दोस्रो कुरा"
    assert english_edit_is_stale(edited)
    # Re-translation refreshes the machine English, but the human edit still needs a look.
    edited.english_source_hash = translation_fingerprint("दोस्रो कुरा")
    assert not english_is_stale(edited) and english_edit_is_stale(edited)
    edited.english_edit_source_hash = translation_fingerprint("दोस्रो कुरा")  # admin saved it
    assert not english_edit_is_stale(edited)


def reference_fingerprint(text: str) -> str:
    """The original implementation: stored hashes were made with it."""
    normalized = unicodedata.normalize("NFC", text).casefold()
    words = "".join(" " if unicodedata.category(c)[0] in "PZC" else c for c in normalized)
    return hashlib.sha256(" ".join(words.split()).encode()).hexdigest()


def test_fingerprints_match_the_ones_already_stored() -> None:
    rng = random.Random(523)  # noqa: S311
    alphabets = [
        range(0x00, 0x180),  # ASCII, Latin-1, controls
        range(0x300, 0x370),  # combining marks
        range(0x900, 0x980),  # Devanagari, danda
        range(0x2000, 0x2070),  # spaces, joiners, punctuation
        range(0xE000, 0xE010),  # private use
        range(0x1F300, 0x1F650),  # emoji
        range(0x11400, 0x11480),  # Newa
        range(0x10FFF0, 0x110000),  # unassigned
    ]
    for _ in range(3000):
        chars = [chr(rng.choice(rng.choice(alphabets))) for _ in range(rng.randrange(60))]
        if rng.random() < 0.2:
            chars.append(chr(rng.randrange(0xE000, 0x110000)))
        text = "".join(chars)
        assert translation_fingerprint(text) == reference_fingerprint(text), repr(text)
