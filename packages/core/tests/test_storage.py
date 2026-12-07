import errno
import shutil
from pathlib import Path

import pytest

from swayambhu_core.db import sqlalchemy_url
from swayambhu_core.storage import LocalMediaStore, file_sha256


def test_put_then_read_back_then_delete(tmp_path: Path) -> None:
    store = LocalMediaStore(tmp_path / "media")
    source = tmp_path / "talk.mp3"
    source.write_bytes(b"audio")

    store.put("interviews/abc/original.mp3", source)
    with store.local_copy("interviews/abc/original.mp3") as copy:
        assert copy.read_bytes() == b"audio"
    assert not list((tmp_path / "media").rglob("*.partial"))

    store.delete("interviews/abc/original.mp3")
    store.delete("interviews/abc/original.mp3")  # already gone is fine
    with pytest.raises(FileNotFoundError), store.local_copy("interviews/abc/original.mp3"):
        pass


@pytest.mark.parametrize("key", ["", "/etc/passwd", "../outside", "a/../../b", "a//b", "./a"])
def test_keys_cannot_escape_the_media_directory(tmp_path: Path, key: str) -> None:
    with pytest.raises(ValueError, match="Invalid storage key"):
        LocalMediaStore(tmp_path).delete(key)


def test_database_url_uses_psycopg_3() -> None:
    url = sqlalchemy_url("postgresql://u@db:5432/archive")
    assert (url.drivername, url.host, url.database) == ("postgresql+psycopg", "db", "archive")


def test_file_sha256(tmp_path: Path) -> None:
    path = tmp_path / "f"
    path.write_bytes(b"abc")
    assert file_sha256(path) == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"


def test_put_can_move_instead_of_copying(tmp_path: Path) -> None:
    store = LocalMediaStore(tmp_path / "media")
    upload = tmp_path / "upload"
    upload.write_bytes(b"audio")
    store.put("a/original.wav", upload, move=True)
    assert not upload.exists()
    with store.local_copy("a/original.wav") as stored:
        assert stored.read_bytes() == b"audio"


@pytest.mark.parametrize("move", [False, True])
def test_a_failed_put_leaves_no_partial_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, move: bool
) -> None:
    def disk_full(source: Path, target: Path) -> None:
        target.write_bytes(b"au")
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(shutil, "move" if move else "copyfile", disk_full)
    upload = tmp_path / "upload"
    upload.write_bytes(b"audio")
    with pytest.raises(OSError, match="No space"):
        LocalMediaStore(tmp_path / "media").put("a/original.wav", upload, move=move)
    assert list((tmp_path / "media" / "a").iterdir()) == []
    assert upload.read_bytes() == b"audio"


def test_a_move_that_cannot_be_published_keeps_the_only_copy(tmp_path: Path) -> None:
    (tmp_path / "media" / "a" / "original.wav").mkdir(parents=True)  # replace() fails on it
    upload = tmp_path / "upload"
    upload.write_bytes(b"audio")
    with pytest.raises(OSError):
        LocalMediaStore(tmp_path / "media").put("a/original.wav", upload, move=True)
    assert (tmp_path / "media" / "a" / "original.wav.partial").read_bytes() == b"audio"


def test_put_keeping_source_leaves_the_source_for_the_caller_to_delete(tmp_path: Path) -> None:
    upload = tmp_path / "uploads" / "abc"
    upload.parent.mkdir()
    upload.write_bytes(b"audio")
    store = LocalMediaStore(tmp_path / "media")
    store.put_keeping_source("a/original.wav", upload)
    store.put_keeping_source("a/original.wav", upload)  # a retry replaces it
    assert upload.read_bytes() == b"audio"
    with store.local_copy("a/original.wav") as path:
        assert path.read_bytes() == b"audio"
    assert [p.name for p in path.parent.iterdir()] == ["original.wav"]  # no partials left


def test_delete_prefix_removes_one_folder_only(tmp_path: Path) -> None:
    source = tmp_path / "f"
    source.write_bytes(b"audio")
    store = LocalMediaStore(tmp_path / "media")
    for key in ("interviews/a/original.wav", "interviews/a/playback.m4a", "interviews/ab/x"):
        store.put(key, source)
    store.delete_prefix("interviews/a")
    store.delete_prefix("interviews/a")  # already gone: fine
    assert [f.name for f in store.folders("interviews")] == ["ab"]
    with pytest.raises(ValueError, match="Invalid storage key"):
        store.delete_prefix("interviews/..")


def test_folders_of_a_missing_prefix_is_empty(tmp_path: Path) -> None:
    assert list(LocalMediaStore(tmp_path).folders("interviews")) == []
