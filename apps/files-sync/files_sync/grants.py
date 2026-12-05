"""Per-folder grants. A grant on a folder covers everything below it. Owners see and edit everything.

Stored as `<root>/.ledgetop/grants.json`: {"version": 1, "grants": [{"path": "Clients/A", "staff": ["id", ...]}]}.
"""
from __future__ import annotations

import json
import os
import threading
import uuid

EDIT, TRAVERSE, NONE = "edit", "traverse", None


def _grant_path(path) -> tuple[str, ...]:
    """A grant names a real folder below the root; anything else ('', '/', '..', hidden names) is ignored."""
    from .store import StoreError, parts_of
    try:
        return parts_of(path) if isinstance(path, str) else ()
    except StoreError:
        return ()


class StaleGrant(Exception):
    """The folder's people changed since the editor loaded them."""


class Grants:
    def __init__(self, path: str, owners: frozenset[str]):
        self.path, self.owners = path, owners
        self.lock = threading.Lock()
        self.edit_lock = threading.Lock()  # one owner edit at a time: read, change one path, write
        self.stamp = None
        self.grants: list[tuple[tuple[str, ...], frozenset[str]]] = []

    def _load(self):
        try:
            stat = os.stat(self.path)
        except FileNotFoundError:
            self.stamp, self.grants = None, []
            return
        if (stat.st_mtime_ns, stat.st_size) == self.stamp:
            return
        with open(self.path, encoding="utf-8") as handle:
            document = json.load(handle)
        if document.get("version") != 1 or not isinstance(document.get("grants"), list):
            raise ValueError("grants.json has an unknown shape")
        self.grants = [(parts, frozenset(g["staff"])) for g in document["grants"] if (parts := _grant_path(g["path"]))]
        self.stamp = (stat.st_mtime_ns, stat.st_size)

    def snapshot(self):
        with self.lock:
            self._load()
            return list(self.grants)

    def access(self, staff_id: str, parts: tuple[str, ...]):
        """edit: inside a granted folder. traverse: an ancestor of one (names only). None: nothing."""
        if staff_id in self.owners:
            return EDIT
        result = NONE
        for path, staff in self.snapshot():
            if staff_id not in staff:
                continue
            if parts[:len(path)] == path:
                return EDIT
            if path[:len(parts)] == parts:
                result = TRAVERSE
        return result

    def protected(self, staff_id: str, parts: tuple[str, ...]) -> bool:
        """Staff can change everything inside a granted folder, but not delete or move a granted folder or one that
        holds a grant (anyone's). Compared case-folded: the dataset may be case-insensitive."""
        folded = tuple(p.casefold() for p in parts)
        return staff_id not in self.owners and any(
            tuple(p.casefold() for p in path[:len(folded)]) == folded for path, _ in self.snapshot())

    def set(self, path: tuple[str, ...], staff: list[str], base: list[str]):
        """Replace one path's people, only if they are still `base` (what the editor saw); else 409."""
        with self.edit_lock:
            rows = {p: sorted(s) for p, s in self.snapshot()}
            if rows.get(path, []) != sorted(set(base)):
                raise StaleGrant()
            rows[path] = staff
            self.save([{"path": "/".join(p), "staff": s} for p, s in rows.items()])

    def save(self, grants: list[dict]):
        """Atomic replace through a unique temporary file; empty staff lists are dropped. Owner edits go through set()."""
        clean = sorted(({"path": "/".join(p for p in g["path"].split("/") if p), "staff": sorted(set(g["staff"]))}
                        for g in grants if g["staff"]), key=lambda g: g["path"])
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        temporary = f"{self.path}.{uuid.uuid4().hex}.tmp"
        try:
            with open(temporary, "x", encoding="utf-8") as handle:
                json.dump({"version": 1, "grants": clean}, handle, indent=1)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, self.path)
        except BaseException:
            if os.path.exists(temporary):
                os.unlink(temporary)
            raise
        with self.lock:
            self.stamp = None
