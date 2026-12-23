"""Shared logging helpers for the tools: timestamped log lines and elapsed-time formatting."""
import time


def log(*args, **kw):
    kw.setdefault("flush", True)
    print(time.strftime("[%H:%M:%S]"), *args, **kw)


def fmt_elapsed(sec):
    sec = int(round(sec))
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h}h {m:02d}m {s:02d}s"
    if m:
        return f"{m}m {s:02d}s"
    return f"{s}s"
