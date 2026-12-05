"""Per-folder grants. A grant on a folder covers everything below it. Owners see and edit everything.

Stored as `<root>/.ledgetop/grants.json`: {"version": 1, "grants": [{"path": "Clients/A", "staff": ["id", ...]}]}.
"""
from __future__ import annotations

import json
import os
import threading

EDIT, TRAVERSE, NONE = "edit", "traverse", None


class Grants:
    def __init__(self, path: str, owners: frozenset[str]):
        self.path, self.owners = path, owners
        self.lock = threading.Lock()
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
        self.grants = [(tuple(p for p in g["path"].split("/") if p), frozenset(g["staff"])) for g in document["grants"]]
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
        """Staff can change everything inside a granted folder, but not delete or move the granted folder itself."""
        return staff_id not in self.owners and any(path == parts for path, _ in self.snapshot())

    def save(self, grants: list[dict]):
        """Owner edits only. Atomic replace; empty staff lists are dropped."""
        clean = sorted(({"path": "/".join(p for p in g["path"].split("/") if p), "staff": sorted(set(g["staff"]))}
                        for g in grants if g["staff"]), key=lambda g: g["path"])
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        temporary = self.path + ".tmp"
        with open(temporary, "w", encoding="utf-8") as handle:
            json.dump({"version": 1, "grants": clean}, handle, indent=1)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, self.path)
        with self.lock:
            self.stamp = None
