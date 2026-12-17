"""Live auction updates pushed to every open screen (Server-Sent Events).

One watcher thread per auction per gunicorn process, only while someone in
that process is watching. Every WATCH_INTERVAL it runs the auction's timed
rules (tick_auction) and a cheap change check (live_fingerprint); when
something changed it builds the payload ONCE and wakes every subscribed
stream. A bid/drop/etc. handled by this same process wakes the watcher at
once (poke), so the captain who acted and everyone else see it immediately;
a change made by the other gunicorn process shows up within one interval.

Polling GET /auction/<id> still works exactly as before -- the frontend falls
back to it whenever a stream can't be opened (e.g. this process is full).
"""
import logging
import threading
import time

logger = logging.getLogger(__name__)

WATCH_INTERVAL = 0.75          # seconds between change checks
IDLE_STOP_SECONDS = 10         # watcher exits this long after its last subscriber leaves
MAX_STREAMS_PER_PROCESS = 40   # beyond this, clients fall back to polling

_lock = threading.Lock()
_watchers = {}                 # auction_id -> _Watcher
_stream_count = 0


class StreamsFull(Exception):
    pass


class _Watcher:
    def __init__(self, app, auction_id):
        self.app = app
        self.auction_id = auction_id
        self.cond = threading.Condition()
        self.wake = threading.Event()
        self.version = 0
        self.full = None
        self.spectator = None
        self.gone = False
        self.subscribers = 0
        self.empty_since = None
        self.thread = threading.Thread(target=self._run, name=f"auction-live-{auction_id}", daemon=True)

    def _run(self):
        from ..routes.auction import (build_auction_payload, live_fingerprint,
                                      spectator_view, tick_auction)
        last_fp = None
        with self.app.app_context():
            while True:
                with _lock:
                    if self.subscribers == 0:
                        self.empty_since = self.empty_since or time.monotonic()
                        if time.monotonic() - self.empty_since > IDLE_STOP_SECONDS:
                            _watchers.pop(self.auction_id, None)
                            return
                    else:
                        self.empty_since = None
                try:
                    auction = tick_auction(self.auction_id)
                    if auction is None:
                        self._publish(None, None, gone=True)
                    else:
                        fp = live_fingerprint(auction)
                        if fp != last_fp:
                            payload = build_auction_payload(self.auction_id)
                            self._publish(payload, spectator_view(payload))
                            last_fp = fp
                except Exception:
                    logger.exception("auction live watcher %s failed a tick", self.auction_id)
                    time.sleep(2)
                self.wake.wait(WATCH_INTERVAL)
                self.wake.clear()

    def _publish(self, full, spectator, gone=False):
        with self.cond:
            self.full, self.spectator, self.gone = full, spectator, gone
            self.version += 1
            self.cond.notify_all()

    def wait(self, seen_version, audience, timeout):
        """Blocks until there's a version newer than seen_version (or timeout).
        Returns (payload or None, version, gone)."""
        with self.cond:
            if self.version <= seen_version:
                self.cond.wait(timeout)
            if self.version <= seen_version:
                return None, seen_version, self.gone
            payload = self.spectator if audience == "spectator" else self.full
            return payload, self.version, self.gone


def subscribe(app, auction_id):
    global _stream_count
    with _lock:
        if _stream_count >= MAX_STREAMS_PER_PROCESS:
            raise StreamsFull()
        _stream_count += 1
        watcher = _watchers.get(auction_id)
        if watcher is None:
            watcher = _Watcher(app, auction_id)
            _watchers[auction_id] = watcher
            watcher.subscribers += 1
            watcher.thread.start()
        else:
            watcher.subscribers += 1
        return watcher


def unsubscribe(watcher):
    global _stream_count
    with _lock:
        _stream_count = max(0, _stream_count - 1)
        watcher.subscribers = max(0, watcher.subscribers - 1)


def poke(auction_id):
    """Something just changed this auction in this process -- check now."""
    watcher = _watchers.get(auction_id)
    if watcher:
        watcher.wake.set()
