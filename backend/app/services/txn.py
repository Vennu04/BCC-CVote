"""All-or-nothing writes.

`run_atomic(fn)` calls fn(tx) and makes every write it does land together or
not at all:

* On MongoDB Atlas (a replica set) that is a real multi-document
  transaction: fn passes `tx.session` to each write, and an exception aborts
  the lot.
* On a standalone server (local development, CI), where MongoDB has no
  transactions, fn's writes go straight through, and each one registers how
  to put things back with `tx.on_undo(...)`. If fn raises, those undo steps
  run newest-first and the error is raised again. Same outcome, so the code
  and its tests behave the same in both places.

fn may be called more than once (the driver retries a transaction on a
transient error), so it must do all its reading inside, not before.
"""
import logging

from .. import mongo

logger = logging.getLogger(__name__)
_SUPPORTED = {}


def transactions_supported():
    uri = id(mongo.cx)
    if uri not in _SUPPORTED:
        try:
            hello = mongo.db.command("hello")
            _SUPPORTED[uri] = bool(hello.get("setName")) or hello.get("msg") == "isdbgrid"
        except Exception:  # pragma: no cover - a dead server fails the write anyway
            _SUPPORTED[uri] = False
    return _SUPPORTED[uri]


class _Tx:
    def __init__(self, session):
        self.session = session
        self._undo = []

    def on_undo(self, step):
        """Register how to reverse the write just made (standalone servers only;
        a real transaction rolls back by itself)."""
        if self.session is None:
            self._undo.append(step)

    def rollback(self):
        for step in reversed(self._undo):
            try:
                step()
            except Exception:  # keep undoing the rest
                logger.exception("run_atomic: an undo step failed")
        self._undo = []


def run_atomic(fn):
    if transactions_supported():
        with mongo.cx.start_session() as session:
            return session.with_transaction(lambda s: fn(_Tx(s)))
    tx = _Tx(None)
    try:
        return fn(tx)
    except BaseException:
        tx.rollback()
        raise
