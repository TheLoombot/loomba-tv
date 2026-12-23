#!/usr/bin/env python3
"""Generate channels/<channel>/schedule.json for every channel (or one).

The schedule says how much airtime each show gets; the player turns it into a timeline.

  shows[].slots   how many episodes of that show air per cycle
  each show keeps its own shuffled "deck": its next episode comes off the deck, and the deck
  only reshuffles after every episode has aired, so nothing repeats until the whole show has run.

Fairness strategy (--strategy):
  equal          every show gets the same airtime (default)
  sqrt           airtime proportional to the square root of the show's size
  cap            proportional to size, but no show above --max-share
  proportional   airtime proportional to size (each episode once per loop; the old behavior)
--max-share is also a ceiling for the other strategies (it can never go below 1 / number of shows).

Each video outside any show folder (in the channel root) counts as its own one-video show,
so it gets the same airtime as a whole show folder.

Re-run this when the library changes. The epoch is kept when nothing changed; if the library
or the settings changed it moves to now, so viewers see a one-time jump.

Usage: tools/schedule.py [--channel ID] [--strategy equal] [--max-share 0.15]
                         [--cycle-hours 24] [--epoch ISO8601] [--out DIR]
"""
import argparse, json, math
from datetime import datetime, timedelta, timezone
from pathlib import Path

from tslog import log

ROOT = Path(__file__).resolve().parent.parent
SOLO_PREFIX = "_solo/"    # keeps a root video's show id from colliding with a show folder of the same name


def group_shows(videos):
    """Group catalog videos into shows. Returns {show_id: {"name", "videos": [...]}}."""
    shows = {}
    for v in videos:
        if v.get("show"):
            sid = v["id"].split("/")[0]       # ids mirror the folder layout: first part = show folder
            name = v["show"]
        else:
            sid, name = SOLO_PREFIX + v["id"], None     # a root video is a show of one
        g = shows.setdefault(sid, {"name": name, "videos": []})
        g["videos"].append(v)
    return shows


def shares_for(strategy, shows, max_share):
    """Target share of airtime per show id (sums to 1)."""
    n = len(shows)
    if strategy == "equal":
        base = {sid: 1.0 for sid in shows}
    elif strategy == "sqrt":
        base = {sid: math.sqrt(len(g["videos"])) for sid, g in shows.items()}
    elif strategy in ("cap", "proportional"):
        base = {sid: sum(v["durationSec"] for v in g["videos"]) for sid, g in shows.items()}
    else:
        raise SystemExit(f"unknown strategy: {strategy}")
    total = sum(base.values())
    share = {sid: w / total for sid, w in base.items()}
    if strategy == "proportional":
        return share
    cap = max(max_share, 1.0 / n)             # a cap below an equal split cannot be met
    for _ in range(50):                        # clamp, then hand the excess to the shows under the cap
        over = sum(max(0.0, s - cap) for s in share.values())
        if over < 1e-12:
            break
        under = [sid for sid, s in share.items() if s < cap - 1e-12]
        if not under:
            break
        room = sum(share[sid] for sid in under)
        for sid in share:
            if share[sid] > cap:
                share[sid] = cap
        for sid in under:
            share[sid] += over * share[sid] / room
    return share


def build_schedule(videos, strategy, max_share, cycle_hours):
    groups = group_shows(videos)
    shares = shares_for(strategy, groups, max_share)
    shows = []
    for sid in sorted(groups):
        g = groups[sid]
        vids = sorted(g["videos"], key=lambda v: v["id"])
        total_sec = sum(v["durationSec"] for v in vids)
        avg = total_sec / len(vids)
        if len(groups) == 1:
            slots = len(vids)                  # one show: a cycle is just one pass through it
        else:
            slots = max(1, round(shares[sid] * cycle_hours * 3600 / avg))
        shows.append({
            "id": sid, "name": g["name"], "slots": slots,
            "videos": [{"videoId": v["id"], "title": v["title"], "durationSec": v["durationSec"]}
                       for v in vids],
        })
    return shows


def report(shows, name):
    cycle_sec = sum(s["slots"] * (sum(v["durationSec"] for v in s["videos"]) / len(s["videos"])) for s in shows)
    log(f"{name}: {sum(len(s['videos']) for s in shows)} videos in {len(shows)} show(s); "
          f"cycle ~{cycle_sec / 3600:.1f} h")
    if len(shows) < 2:
        return
    log(f"  {'show':36} {'eps':>4} {'slots':>5} {'airtime':>8} {'plays/ep/day':>13} {'days per run':>13}")
    cycles_per_day = 86400 / cycle_sec
    for s in sorted(shows, key=lambda s: -s["slots"] * sum(v["durationSec"] for v in s["videos"]) / len(s["videos"])):
        avg = sum(v["durationSec"] for v in s["videos"]) / len(s["videos"])
        share = s["slots"] * avg / cycle_sec
        n = len(s["videos"])
        label = (s["name"] or s["videos"][0]["title"])[:35]
        log(f"  {label:36} {n:>4} {s['slots']:>5} {100 * share:>7.1f}% "
              f"{s['slots'] * cycles_per_day / n:>13.2f} {n / (s['slots'] * cycles_per_day):>13.1f}")


def main():
    ap = argparse.ArgumentParser(usage=__doc__)
    ap.add_argument("--channel", help="channel id (default: all)")
    ap.add_argument("--strategy", default="equal", choices=["equal", "sqrt", "cap", "proportional"])
    ap.add_argument("--max-share", type=float, default=0.15, help="ceiling on any show's airtime share")
    ap.add_argument("--cycle-hours", type=float, default=24.0, help="airtime budget of one cycle")
    ap.add_argument("--epoch", help="force the epoch (default: keep it if nothing changed, else now)")
    ap.add_argument("--out", type=Path, default=ROOT / "public")
    args = ap.parse_args()

    cats = sorted((args.out / "channels").glob("*/catalog.json"))
    if args.channel:
        cats = [c for c in cats if c.parent.name == args.channel]
        if not cats:
            raise SystemExit(f"no such channel: {args.channel}")
    if not cats:
        raise SystemExit("no channels found; run tools/ingest.py first")

    totals = {"videos": 0, "sec": 0.0, "encoded": 0, "source": 0}
    for cat_path in cats:
        ch = cat_path.parent
        cat = json.loads(cat_path.read_text())
        videos = cat["videos"]
        if not videos:
            log(f"{ch.name}: empty catalog, skipped")
            continue
        content = {
            "version": 2,
            "strategy": args.strategy,
            "settings": {"maxShare": args.max_share, "cycleHours": args.cycle_hours},
            "shows": build_schedule(videos, args.strategy, args.max_share, args.cycle_hours),
        }
        sched_path = ch / "schedule.json"
        epoch = args.epoch
        if not epoch and sched_path.exists():
            old = json.loads(sched_path.read_text())
            if all(old.get(k) == content[k] for k in content):
                epoch = old.get("epoch")        # nothing changed: viewers see no jump
        if not epoch:
            # an hour in the past, so a viewer whose clock runs a bit behind is never before the epoch
            epoch = (datetime.now(timezone.utc) - timedelta(hours=1)).replace(
                minute=0, second=0, microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")
        datetime.fromisoformat(epoch.replace("Z", "+00:00"))   # validate
        out = {"generatedAt": datetime.now(timezone.utc).isoformat(), "epoch": epoch, **content}
        sched_path.write_text(json.dumps(out, indent=2))
        report(content["shows"], cat.get("name", ch.name))

        sec = sum(v["durationSec"] for v in videos)
        encoded = 0
        for v in videos:
            d = ch / v["id"]
            if d.is_dir():
                encoded += sum(f.stat().st_size for f in d.iterdir() if f.is_file())
        source = sum(v.get("size", 0) for v in videos)
        log(f"  library: {sec / 3600:.2f} h, {human(encoded)} encoded (sources: {human(source)})")
        totals["videos"] += len(videos); totals["sec"] += sec
        totals["encoded"] += encoded; totals["source"] += source

    if totals["videos"]:
        log(f"total: {totals['videos']} videos, {totals['sec'] / 3600:.2f} hours, "
              f"{human(totals['encoded'])} encoded (sources: {human(totals['source'])})")


def human(n):
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1000 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.2f} {unit}"
        n /= 1000


if __name__ == "__main__":
    main()
