#!/usr/bin/env python3
"""Generate public/schedule.json from public/catalog.json.

Shuffle with no repeats until every video has played once, then reshuffle.
Usage: tools/schedule.py [--days 30] [--seed N]
"""
import argparse, json, random
from datetime import datetime, timedelta, timezone
from pathlib import Path

PUBLIC = Path(__file__).resolve().parent.parent / "public"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=30)
    ap.add_argument("--seed", type=int, default=None)
    args = ap.parse_args()

    videos = json.loads((PUBLIC / "catalog.json").read_text())["videos"]
    if not videos:
        raise SystemExit("catalog is empty; run tools/ingest.py first")
    rng = random.Random(args.seed)

    # Start at the top of the current hour so the schedule always covers "now".
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    end = now + timedelta(days=args.days)
    t, entries, last = now, [], None
    while t < end:
        order = videos[:]
        rng.shuffle(order)
        if last and len(order) > 1 and order[0]["id"] == last:
            order[0], order[1] = order[1], order[0]  # avoid back-to-back repeat across cycles
        for v in order:
            entries.append({
                "videoId": v["id"], "title": v["title"],
                "start": t.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
                "durationSec": v["durationSec"],
            })
            t += timedelta(seconds=v["durationSec"])
            last = v["id"]
            if t >= end:
                break

    out = {"generatedAt": datetime.now(timezone.utc).isoformat(), "entries": entries}
    (PUBLIC / "schedule.json").write_text(json.dumps(out, indent=2))
    print(f"wrote {len(entries)} entries covering {args.days} days")


if __name__ == "__main__":
    main()
