"""Make two small, distinguishable dance stand-ins for qa_cabinet_roles --playback."""
import argparse
import json
import os
from pathlib import Path
import subprocess


def create_fixture(directory: Path, ffmpeg: str) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    if any(directory.iterdir()):
        raise ValueError("Choose an empty directory for synthetic recordings")

    def encode(*args: str) -> None:
        subprocess.run(
            [ffmpeg, "-nostdin", "-v", "error", "-n", *args],
            check=True, cwd=directory, timeout=60,
        )

    dances = []
    for name, title, color, frequency in (
        ("waltz", "Учебный вальс", "red", 440),
        ("polka", "Учебная полька", "blue", 880),
    ):
        # A fixed colour strip allows the test to sample the decoded picture
        # while the rest of each frame moves. Both MP4s carry their own tone.
        encode(
            "-f", "lavfi", "-i", f"testsrc2=s=320x180:r=24:d=8,drawbox=w=80:h=ih:c={color}:t=fill",
            "-f", "lavfi", "-i", f"sine=f={frequency}:r=48000:d=8",
            "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-preset", "veryfast",
            "-c:a", "aac", "-movflags", "+faststart", name + ".mp4",
        )
        encode("-i", name + ".mp4", "-frames:v", "1", name + ".jpg")
        if name == "waltz":
            # A third tone for switching between native music and video controls.
            encode("-f", "lavfi", "-i", "sine=f=660:r=48000:d=8", "-c:a", "aac", "music.m4a")
        dances.append({
            "id": name, "title": title, "duration": 8, "video": name + ".mp4",
            "poster": name + ".jpg", "audio": "music.m4a" if name == "waltz" else None,
            "chapters": [{"id": "intro", "title": "Вступление", "start": 0, "end": 4}],
            "questions": [],
        })
    (directory / "catalog.json").write_text(
        json.dumps({"version": 1, "dances": dances}, ensure_ascii=False, indent=2), encoding="utf-8"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--ffmpeg", default=os.environ.get("MESSENGER_FFMPEG_PATH") or "ffmpeg")
    options = parser.parse_args()
    create_fixture(options.out, options.ffmpeg)
