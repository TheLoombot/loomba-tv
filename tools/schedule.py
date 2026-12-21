#!/usr/bin/env python3
"""Generate channels/<channel>/schedule.json for every channel (or one).

A schedule is a single cycle: the channel's videos plus a fixed epoch. The player
loops it forever and reshuffles every cycle with a seeded shuffle, so all viewers
see the same order and the file never expires. Re-run this only when the library
changes (adding/removing videos changes the cycle length, so "now playing" jumps).

Usage: tools/schedule.py [--channel ID] [--epoch 2026-01-01T00:00:00Z] [--out DIR]
"""
import argparse, json
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_EPOCH = "2026-01-01T00:00:00Z"


def human(n):
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1000 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.2f} {unit}"
        n /= 1000


def encoded_size(ch_dir, videos):
    """Bytes of encoded output (segments + playlist) for the given catalog videos."""
    total, missing = 0, 0
    for v in videos:
        d = ch_dir / v["id"]
        if not d.is_dir():
            missing += 1
            continue
        total += sum(f.stat().st_size for f in d.iterdir() if f.is_file())
    return total, missing


def main():
    ap = argparse.ArgumentParser(usage=__doc__)
    ap.add_argument("--channel", help="channel id (default: all)")
    ap.add_argument("--epoch", help=f"cycle 0 starts here (default: keep existing, else {DEFAULT_EPOCH})")
    ap.add_argument("--out", type=Path, default=ROOT / "public")
    args = ap.parse_args()

    cats = sorted((args.out / "channels").glob("*/catalog.json"))
    if args.channel:
        cats = [c for c in cats if c.parent.name == args.channel]
        if not cats:
            raise SystemExit(f"no such channel: {args.channel}")
    if not cats:
        raise SystemExit("no channels found; run tools/ingest.py first")

    grand = {"videos": 0, "sec": 0.0, "encoded": 0, "source": 0}
    for cat_path in cats:
        ch = cat_path.parent
        videos = json.loads(cat_path.read_text())["videos"]
        if not videos:
            print(f"{ch.name}: empty catalog, skipped")
            continue
        sched_path = ch / "schedule.json"
        epoch = args.epoch
        if not epoch and sched_path.exists():
            epoch = json.loads(sched_path.read_text()).get("epoch")  # keep it stable across regenerations
        epoch = epoch or DEFAULT_EPOCH
        datetime.fromisoformat(epoch.replace("Z", "+00:00"))  # validate

        out = {
            "generatedAt": datetime.now(timezone.utc).isoformat(),
            "epoch": epoch,
            "videos": [{"videoId": v["id"], "title": v["title"], "show": v.get("show"),
                        "durationSec": v["durationSec"]} for v in sorted(videos, key=lambda v: v["id"])],
        }
        sched_path.write_text(json.dumps(out, indent=2))
        sec = sum(v["durationSec"] for v in videos)
        encoded, missing = encoded_size(ch, videos)
        source = sum(v.get("size", 0) for v in videos)
        print(f"{ch.name}: {len(videos)} videos, {sec / 3600:.2f}-hour cycle, "
              f"{human(encoded)} encoded (sources: {human(source)})")
        if missing:
            print(f"  warning: {missing} video(s) in the catalog have no encoded output on disk")
        grand["videos"] += len(videos); grand["sec"] += sec
        grand["encoded"] += encoded; grand["source"] += source

    if grand["videos"]:
        print(f"total: {grand['videos']} videos, {grand['sec'] / 3600:.2f} hours, "
              f"{human(grand['encoded'])} encoded (sources: {human(grand['source'])})")


if __name__ == "__main__":
    main()
