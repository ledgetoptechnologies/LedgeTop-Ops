"""The Jobs dataset: Linux fd-relative operations that never follow a symbolic link.

shortcut: compare-then-act on etags holds a process lock, not a filesystem lock, so run one replica; add an
advisory lock on the NAS if files-sync ever runs more than one.
"""
from __future__ import annotations

import fnmatch
import os
import shutil
import stat
import threading
import unicodedata
import uuid

RESERVED = ".ledgetop"  # grants and service state at the dataset root
TEMP_PREFIX = ".~ltsync-"
# OS and sync-tool junk only. Beau's R2 exclude list (Dump, Map, Proxy, Archive, *.bak...) is for the client R2 view.
JUNK = ("thumbs.db", ".ds_store", ".stfolder", ".stignore", TEMP_PREFIX.lower() + "*")
CHUNK = 1024 * 1024


class StoreError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code
        super().__init__(code)


def hidden(name: str, at_root: bool) -> bool:
    lower = name.lower()
    return (at_root and name == RESERVED) or any(fnmatch.fnmatchcase(lower, pattern) for pattern in JUNK)


def parts_of(path: str) -> tuple[str, ...]:
    """'' is the root. Forward slashes only; no empty, dot, control or Windows-reserved characters."""
    if not isinstance(path, str) or len(path.encode()) > 4096:
        raise StoreError(400, "bad-path")
    if path == "":
        return ()
    parts = tuple(path.split("/"))
    for part in parts:
        if part in ("", ".", "..") or len(part.encode()) > 255 or any(c in part for c in '\\:*?"<>|') \
                or any(unicodedata.category(c) in ("Cc", "Cf", "Cs") for c in part) or part != part.rstrip(" ."):
            raise StoreError(400, "bad-path")
    if parts[0] == RESERVED or any(hidden(p, False) for p in parts):
        raise StoreError(404, "not-found")
    return parts


def etag(st) -> str:
    return f'"{st.st_size:x}-{st.st_mtime_ns:x}"'


class Store:
    def __init__(self, root: str):
        self.root = root
        self.lock = threading.Lock()

    def _dir(self, parts):
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            for part in parts:
                try:
                    next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
                except (FileNotFoundError, NotADirectoryError):
                    raise StoreError(404, "not-found")
                except OSError as error:  # ELOOP: a symbolic link
                    raise StoreError(404, "not-found") from error
                os.close(fd)
                fd = next_fd
            return fd
        except BaseException:
            os.close(fd)
            raise

    @staticmethod
    def _stat(dir_fd, name):
        try:
            st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        except FileNotFoundError:
            return None
        return st if stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode) else None

    @staticmethod
    def _exists(dir_fd, name):
        try:
            os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
            return True
        except FileNotFoundError:
            return False

    def list(self, parts):
        fd = self._dir(parts)
        try:
            entries = []
            for name in os.listdir(fd):
                if hidden(name, not parts):
                    continue
                st = self._stat(fd, name)
                if st is None:
                    continue
                directory = stat.S_ISDIR(st.st_mode)
                entries.append({"name": name, "dir": directory, "size": 0 if directory else st.st_size,
                                "mtime": st.st_mtime_ns, "etag": None if directory else etag(st)})
            return sorted(entries, key=lambda e: e["name"])
        finally:
            os.close(fd)

    def info(self, parts):
        if not parts:
            return {"dir": True}
        fd = self._dir(parts[:-1])
        try:
            st = self._stat(fd, parts[-1])
            if st is None:
                raise StoreError(404, "not-found")
            return {"dir": stat.S_ISDIR(st.st_mode), "size": st.st_size, "mtime": st.st_mtime_ns, "etag": etag(st)}
        finally:
            os.close(fd)

    def open_read(self, parts):
        """Returns (file object, stat). The caller closes the file."""
        if not parts:
            raise StoreError(404, "not-found")
        fd = self._dir(parts[:-1])
        try:
            file_fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
        except OSError:
            raise StoreError(404, "not-found")
        finally:
            os.close(fd)
        st = os.fstat(file_fd)
        if not stat.S_ISREG(st.st_mode):
            os.close(file_fd)
            raise StoreError(404, "not-found")
        return os.fdopen(file_fd, "rb"), st

    @staticmethod
    def _check(current, if_match, if_none_match):
        if if_none_match == "*" and current is not None:
            raise StoreError(412, "exists")
        if if_match is not None and (current is None or stat.S_ISDIR(current.st_mode) or etag(current) != if_match):
            raise StoreError(412, "changed")
        if if_match is None and if_none_match != "*":
            raise StoreError(428, "precondition-required")

    def write(self, parts, body, length, if_match=None, if_none_match=None):
        """Streams `length` bytes to a temporary file, then replaces the target only if its etag still matches."""
        if not parts:
            raise StoreError(400, "bad-path")
        fd = self._dir(parts[:-1])
        temporary = f"{TEMP_PREFIX}{uuid.uuid4().hex}"
        try:
            self._check(self._stat(fd, parts[-1]), if_match, if_none_match)
            out_fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o664, dir_fd=fd)
            try:
                with os.fdopen(out_fd, "wb") as out:
                    remaining = length
                    while remaining:
                        chunk = body.read(min(CHUNK, remaining))
                        if not chunk:
                            raise StoreError(400, "short-body")
                        out.write(chunk)
                        remaining -= len(chunk)
                    out.flush()
                    os.fsync(out.fileno())
                with self.lock:
                    self._check(self._stat(fd, parts[-1]), if_match, if_none_match)
                    committed = os.stat(temporary, dir_fd=fd, follow_symlinks=False)  # rename keeps size and mtime
                    os.rename(temporary, parts[-1], src_dir_fd=fd, dst_dir_fd=fd)
            except BaseException:
                try:
                    os.unlink(temporary, dir_fd=fd)
                except FileNotFoundError:
                    pass
                raise
            return etag(committed)  # this write's version, even if another write has landed since
        finally:
            os.close(fd)

    def delete(self, parts, if_match=None):
        """A file needs its current etag. A folder (no If-Match) is removed with everything in it (NAS snapshots are
        the undo). An If-Match never matches a folder, so a stale file delete can't remove a folder that replaced it."""
        if not parts:
            raise StoreError(400, "bad-path")
        fd = self._dir(parts[:-1])
        try:
            with self.lock:
                current = self._stat(fd, parts[-1])
                if current is None:
                    raise StoreError(404, "not-found")
                if if_match is not None or not stat.S_ISDIR(current.st_mode):
                    self._check(current, if_match, None)
                if stat.S_ISDIR(current.st_mode):
                    shutil.rmtree(parts[-1], dir_fd=fd)
                else:
                    os.unlink(parts[-1], dir_fd=fd)
        finally:
            os.close(fd)

    def mkdir(self, parts):
        if not parts:
            raise StoreError(400, "bad-path")
        fd = self._dir(parts[:-1])
        try:
            os.mkdir(parts[-1], 0o775, dir_fd=fd)
        except FileExistsError:
            current = self._stat(fd, parts[-1])
            if current is None or not stat.S_ISDIR(current.st_mode):
                raise StoreError(412, "exists")
        finally:
            os.close(fd)

    def move(self, source, target, if_match=None):
        """Never overwrites. A file move needs its current etag."""
        if not source or not target or target[:len(source)] == source:
            raise StoreError(400, "bad-path")
        src_fd, dst_fd = self._dir(source[:-1]), None
        try:
            dst_fd = self._dir(target[:-1])
            with self.lock:
                current = self._stat(src_fd, source[-1])
                if current is None:
                    raise StoreError(404, "not-found")
                if if_match is not None or not stat.S_ISDIR(current.st_mode):
                    self._check(current, if_match, None)
                if self._exists(dst_fd, target[-1]):
                    raise StoreError(412, "exists")
                os.rename(source[-1], target[-1], src_dir_fd=src_fd, dst_dir_fd=dst_fd)
        finally:
            os.close(src_fd)
            if dst_fd is not None:
                os.close(dst_fd)
