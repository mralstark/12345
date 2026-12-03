"""Identify the same public WebView release in the bot, API and nested module URLs."""
import hashlib
from pathlib import Path


def asset_names(directory: Path):
    return sorted(f.relative_to(directory).as_posix() for f in directory.rglob("*")
                  if f.is_file() and f.suffix.lower() not in {".txt", ".map"})


def release_id(directory: Path, names):
    digest = hashlib.sha256()
    for name in names:
        with (directory / name).open("rb") as stream:
            checksum = hashlib.file_digest(stream, "sha256").digest()
        digest.update(name.encode() + b"\0" + checksum)
    return str(int.from_bytes(digest.digest()[:8], "big"))
