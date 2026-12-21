#!/usr/bin/env python3
"""Encode source videos to 480p HLS and register them in public/catalog.json.

Usage: tools/ingest.py [--fast] [--jobs N] <file> [<file> ...]

  --fast    use the Apple hardware encoder (h264_videotoolbox) and hardware
            decode; much faster, slightly less efficient per bit.
  --jobs N  encode N files at once (helps with libx264; little gain with --fast).
"""
import argparse, hashlib, json, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
CATALOG = PUBLIC / "catalog.json"


def load_catalog():
    return json.loads(CATALOG.read_text()) if CATALOG.exists() else {"videos": []}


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


def video_args(fast):
    common = ["-vf", "scale=-2:480,setsar=1", "-r", "30", "-g", "60", "-keyint_min", "60",
              "-pix_fmt", "yuv420p"]
    if fast:
        return common + ["-c:v", "h264_videotoolbox", "-profile:v", "main",
                         "-b:v", "1000k", "-maxrate", "1200k", "-bufsize", "2400k",
                         "-allow_sw", "1"]
    return common + ["-c:v", "libx264", "-preset", "medium", "-profile:v", "main",
                     "-b:v", "900k", "-maxrate", "1100k", "-bufsize", "2200k",
                     "-sc_threshold", "0"]


def encode(src, vid, fast):
    """Run ffmpeg for one file. Returns the catalog entry. Safe to call concurrently."""
    out_dir = PUBLIC / "videos" / vid
    out_dir.mkdir(parents=True, exist_ok=True)
    duration = probe_duration(src)
    cmd = ["ffmpeg", "-nostdin", "-loglevel", "error", "-y"]
    if fast:
        cmd += ["-hwaccel", "videotoolbox"]
    cmd += ["-i", str(src)] + video_args(fast)
    if has_audio(src):
        cmd += ["-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-c:a", "aac", "-b:a", "96k", "-ac", "2", "-ar", "48000"]
    else:
        print(f"warning: no audio in {src.name}")
        cmd += ["-an"]
    cmd += ["-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod",
            "-hls_segment_filename", str(out_dir / "seg_%05d.ts"),
            str(out_dir / "index.m3u8")]
    t0 = time.time()
    subprocess.run(cmd, check=True)
    took = time.time() - t0
    print(f"done {src.name}: {duration:.0f}s of video in {took:.1f}s ({duration / took:.1f}x realtime)")
    return {"id": vid, "title": src.stem, "durationSec": round(duration, 2)}


def main():
    ap = argparse.ArgumentParser(usage=__doc__)
    ap.add_argument("files", nargs="+")
    ap.add_argument("--fast", action="store_true")
    ap.add_argument("--jobs", type=int, default=1)
    args = ap.parse_args()

    catalog = load_catalog()
    todo = []
    for f in args.files:
        src = Path(f).resolve()
        vid = hashlib.sha1(src.name.encode()).hexdigest()[:10]
        if any(v["id"] == vid for v in catalog["videos"]):
            print(f"skip (already ingested): {src.name}")
        else:
            todo.append((src, vid))

    failed = []
    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        futures = {pool.submit(encode, src, vid, args.fast): src for src, vid in todo}
        for fut in as_completed(futures):
            try:
                catalog["videos"].append(fut.result())
                CATALOG.write_text(json.dumps(catalog, indent=2))  # only main thread writes
            except Exception as e:
                failed.append(futures[fut].name)
                print(f"FAILED {futures[fut].name}: {e}", file=sys.stderr)

    total = sum(v["durationSec"] for v in catalog["videos"]) / 3600
    print(f"catalog: {len(catalog['videos'])} videos, {total:.2f} hours")
    if failed:
        sys.exit(f"{len(failed)} failed: {', '.join(failed)}")


if __name__ == "__main__":
    main()
