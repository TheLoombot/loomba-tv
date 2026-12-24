#!/usr/bin/env python3
"""Encode videos to 480p HLS, organized by channel, and register them in catalogs.

Usage: tools/ingest.py [options] <channel-dir | name=channel-dir> [...]

Each channel directory is searched recursively for videos. The folder layout is
preserved in the output: the first folder inside a channel is its "show".

  public/channels/<channel>/<folders...>/<video>/index.m3u8
  public/channels/<channel>/catalog.json
  public/channels.json

Options:
  --fast      use the Apple hardware encoder (h264_videotoolbox); much faster,
              slightly less efficient per bit.
  --preset P  x264 speed preset for software encoding (default: faster; medium is
              slower but ~10% smaller files at the same quality). Ignored with --fast.
  --jobs N    encode N files at once. Usually no faster than 1: ffmpeg already uses every core.
  --prune     remove catalog entries and output for sources that no longer exist.
  --out DIR   output root (default: <repo>/public).

Re-running is incremental: files whose path, size and mtime are unchanged are skipped.
"""
import argparse, hashlib, json, re, shutil, subprocess, sys, time, unicodedata
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from tslog import log, fmt_elapsed

ROOT = Path(__file__).resolve().parent.parent
VIDEO_EXTS = {".mp4", ".m4v", ".mkv", ".mov", ".avi", ".webm", ".wmv", ".flv",
              ".mpg", ".mpeg", ".ts", ".m2ts", ".mts", ".3gp", ".ogv"}


def slug(text):
    s = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return s or "u-" + hashlib.sha1(text.encode()).hexdigest()[:6]


def probe_duration(src):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(src)],
        capture_output=True, text=True, check=True).stdout
    return float(out.strip())


def has_audio(src):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries",
         "stream=index", "-of", "csv=p=0", str(src)],
        capture_output=True, text=True, check=True).stdout
    return bool(out.strip())


def video_args(fast, preset):
    common = ["-vf", "scale=-2:480,setsar=1", "-r", "30", "-g", "60", "-keyint_min", "60",
              "-pix_fmt", "yuv420p"]
    if fast:
        return common + ["-c:v", "h264_videotoolbox", "-profile:v", "main",
                         "-b:v", "1000k", "-maxrate", "1200k", "-bufsize", "2400k",
                         "-allow_sw", "1"]
    return common + ["-c:v", "libx264", "-preset", preset, "-profile:v", "main",
                     "-b:v", "900k", "-maxrate", "1100k", "-bufsize", "2200k",
                     "-sc_threshold", "0"]


def encode(src, out_dir, fast, preset, tag=""):
    """Run ffmpeg for one file into out_dir. Returns duration. Safe to run concurrently."""
    if out_dir.exists():
        shutil.rmtree(out_dir)  # stale output from an earlier version of this file
    out_dir.mkdir(parents=True)
    duration = probe_duration(src)
    # Hardware decode (falls back to software for codecs it can't handle) is ~3x faster for HEVC.
    cmd = ["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-hwaccel", "videotoolbox"]
    cmd += ["-i", str(src)] + video_args(fast, preset)
    if has_audio(src):
        # Downmix to stereo first so loudnorm measures (and runs on) 2 channels, not 5.1: ~2x faster.
        cmd += ["-af", "aformat=channel_layouts=stereo,loudnorm=I=-16:TP=-1.5:LRA=11",
                "-c:a", "aac", "-b:a", "96k", "-ar", "48000"]
    else:
        log(f"{tag}warning: no audio in {src.name}")
        cmd += ["-an"]
    cmd += ["-sn", "-dn"]   # no subtitle or data streams: ffmpeg would otherwise write .vtt segments we never serve
    cmd += ["-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod",
            "-hls_segment_filename", str(out_dir / "seg_%05d.ts"),
            str(out_dir / "index.m3u8")]
    log(f"{tag}start {src.name}: {duration:.0f}s of video")
    t0 = time.time()
    try:
        subprocess.run(cmd, check=True)
    except BaseException:
        shutil.rmtree(out_dir, ignore_errors=True)
        raise
    took = time.time() - t0
    log(f"{tag}done {src.name}: {duration:.0f}s of video in {took:.1f}s ({duration / took:.1f}x realtime)")
    return duration


def scan_channel(root):
    """Yield (relative_path, absolute_path) for every video under root, sorted."""
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root)
        if any(part.startswith(".") for part in rel.parts):
            continue
        if p.is_file() and p.suffix.lower() in VIDEO_EXTS:
            yield rel, p


def assign_ids(rels):
    """Map each relative source path to a unique, URL-safe id mirroring the folder layout."""
    ids, used = {}, set()
    for rel in rels:
        base = "/".join([slug(part) for part in rel.parent.parts] + [slug(rel.stem)])
        vid = base
        if vid in used:  # same slug from a different file (e.g. "Ep 1" vs "ep-1", or .mkv vs .mp4)
            vid = base + "-" + hashlib.sha1(str(rel).encode()).hexdigest()[:6]
        used.add(vid)
        ids[rel] = vid
    return ids


def read_json(path, default):
    return json.loads(path.read_text()) if path.exists() else default


def write_channels_index(out_root):
    channels = []
    for cat_path in sorted((out_root / "channels").glob("*/catalog.json")):
        cat = json.loads(cat_path.read_text())
        vids = cat["videos"]
        channels.append({"id": cat_path.parent.name, "name": cat["name"],
                         "videoCount": len(vids),
                         "totalSec": round(sum(v["durationSec"] for v in vids), 2)})
    (out_root / "channels.json").write_text(json.dumps({"channels": channels}, indent=2))


def parse_source(arg):
    name, sep, path = arg.partition("=")
    if sep and not Path(arg).exists():
        root = Path(path).expanduser()
    else:
        name, root = None, Path(arg).expanduser()
    root = root.resolve()
    if not root.is_dir():
        sys.exit(f"not a directory: {root}")
    return (name or root.name), root


def main():
    ap = argparse.ArgumentParser(usage=__doc__)
    ap.add_argument("sources", nargs="+")
    ap.add_argument("--fast", action="store_true")
    ap.add_argument("--preset", default="faster")
    ap.add_argument("--jobs", type=int, default=1)
    ap.add_argument("--prune", action="store_true")
    ap.add_argument("--out", type=Path, default=ROOT / "public")
    args = ap.parse_args()
    out_root = args.out.resolve()

    seen = {}
    jobs, catalogs, failed = [], {}, []
    for arg in args.sources:
        name, root = parse_source(arg)
        root = root.resolve()
        # A source that overlaps the output folder would ingest (and with --prune, delete) our own output.
        if root == out_root or root in out_root.parents or out_root in root.parents:
            sys.exit(f"refusing: source {root} overlaps the output folder {out_root}. "
                     f"Point ingest at your original video folder, not at its own output.")
        ch = slug(name)
        if ch in seen:
            sys.exit(f"two sources map to channel '{ch}': {seen[ch]} and {root}")
        seen[ch] = root
        cat_path = out_root / "channels" / ch / "catalog.json"
        cat = read_json(cat_path, {"name": name, "videos": []})
        cat["name"] = name
        catalogs[ch] = (cat_path, cat)
        by_source = {v["source"]: v for v in cat["videos"]}

        found = dict(scan_channel(root))
        ids = assign_ids(list(found))
        for rel, p in found.items():
            st = p.stat()
            old = by_source.get(str(rel))
            out_dir = out_root / "channels" / ch / ids[rel]
            if (old and old["size"] == st.st_size and old["mtime"] == int(st.st_mtime)
                    and (out_dir / "index.m3u8").exists()):
                continue
            jobs.append((ch, rel, p, ids[rel], out_dir, st, len(jobs) + 1))
        found_strs = {str(r) for r in found}
        for s in [s for s in by_source if s not in found_strs]:
            if args.prune:
                v = by_source[s]
                shutil.rmtree(out_root / "channels" / ch / v["id"], ignore_errors=True)
                cat["videos"].remove(v)
                log(f"pruned: {ch}/{s}")
            else:
                log(f"missing source (use --prune to remove): {ch}/{s}")
        log(f"channel '{name}': {len(found)} videos found, "
              f"{sum(1 for j in jobs if j[0] == ch)} to encode")

    def run(job):
        ch, rel, p, vid, out_dir, st, n = job
        duration = encode(p, out_dir, args.fast, args.preset, f"[{n}/{len(jobs)}] ")
        show = rel.parts[0] if len(rel.parts) > 1 else None
        return ch, {"id": vid, "title": rel.stem, "show": show,
                    "path": list(rel.parent.parts), "source": str(rel),
                    "size": st.st_size, "mtime": int(st.st_mtime),
                    "durationSec": round(duration, 2)}

    def save(ch):
        cat_path, cat = catalogs[ch]
        cat["videos"].sort(key=lambda v: v["source"])
        cat_path.parent.mkdir(parents=True, exist_ok=True)
        cat_path.write_text(json.dumps(cat, indent=2))
        write_channels_index(out_root)  # keep the channel list usable while a long run is in progress

    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        futures = {pool.submit(run, j): j for j in jobs}
        for fut in as_completed(futures):
            ch, rel = futures[fut][0], futures[fut][1]
            try:
                _, entry = fut.result()
            except Exception as e:
                failed.append(f"{ch}/{rel}")
                log(f"[{futures[fut][6]}/{len(jobs)}] FAILED {ch}/{rel}: {e}", file=sys.stderr)
                continue
            cat = catalogs[ch][1]
            cat["videos"] = [v for v in cat["videos"] if v["source"] != entry["source"]]
            cat["videos"].append(entry)
            save(ch)  # only the main thread writes

    for ch in catalogs:
        save(ch)
    write_channels_index(out_root)

    for ch, (_, cat) in catalogs.items():
        hours = sum(v["durationSec"] for v in cat["videos"]) / 3600
        log(f"{ch}: {len(cat['videos'])} videos, {hours:.2f} hours")
    if failed:
        sys.exit(f"{len(failed)} failed: {', '.join(failed)}")


if __name__ == "__main__":
    t_start = time.time()
    try:
        main()
    finally:
        log(f"ingest finished in {fmt_elapsed(time.time() - t_start)}")
