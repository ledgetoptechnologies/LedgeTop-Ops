#!/usr/bin/env python3
"""One-time cleanup of photo originals that already live in the Viewer dataset store.

  leftovers  For every entry in <storage>/imports/datasets, check each file (and each ZIP entry)
             against finalized Viewer dataset files by SHA-256, hashing the stored copy too.
             Dry run by default: writes plan.json + report.md. With --apply --plan <plan.json> it
             deletes only what that reviewed plan marked removable, after confirming size and mtime
             of both the leftover and the stored copy are unchanged since the dry run and, right
             before each delete, that both still hash to the same SHA-256.
  y-report   Read-only: which folders under a source tree (for example Y:/Drone_Jobs) have every
             file checksum-matched in the Viewer. It never deletes anything.
  self-test  Builds a throwaway store and checks both commands.

The database is only read; pass a copy of viewer.sqlite (with its -wal) if the Viewer is running.
"""
import argparse, hashlib, json, os, shutil, sqlite3, stat as stat_module, sys, tempfile, time, zipfile

JUNK = {'thumbs.db', 'desktop.ini', '.ds_store'}  # OS caches; listed, never decide a folder's verdict
CHUNK = 8 * 1024 * 1024


def sha256_stream(read):
    digest = hashlib.sha256()
    while True:
        block = read(CHUNK)
        if not block:
            return digest.hexdigest()
        digest.update(block)


def sha256_file(path):
    with open(path, 'rb') as handle:
        return sha256_stream(handle.read)


class ViewerIndex:
    """Finalized dataset files by (size, sha256); stored copies are hashed once, on demand.
    A row whose hash is still pending or failed (schema 96 hash_state) is not a witness; older databases have no such column."""

    def __init__(self, db_path, storage):
        connection = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
        columns = {row[1] for row in connection.execute('PRAGMA table_info(dataset_files)')}
        verified = " AND f.hash_state = 'verified'" if 'hash_state' in columns else ''
        rows = connection.execute("""SELECT f.byte_size, f.sha256, d.relative_path, f.relative_path, d.id, d.display_name
            FROM dataset_files f JOIN datasets d ON d.id = f.dataset_id
            WHERE d.status = 'finalized' AND d.root_key = 'datasets'""" + verified).fetchall()
        connection.close()
        self.by_key, self.sizes, self.verified = {}, set(), {}
        for size, sha, dataset_path, file_path, dataset_id, name in rows:
            stored = os.path.join(storage, 'datasets', *dataset_path.split('/'), *file_path.split('/'))
            self.by_key.setdefault((size, sha), []).append({'path': stored, 'dataset': dataset_id, 'datasetName': name, 'file': file_path})
            self.sizes.add(size)

    def match(self, size, sha):
        """A stored copy whose bytes really hash to sha, or None."""
        for candidate in self.by_key.get((size, sha), []):
            path = candidate['path']
            if path not in self.verified:
                try:
                    self.verified[path] = sha256_file(path)
                except OSError:
                    self.verified[path] = None
            if self.verified[path] == sha:
                stat = os.stat(path)
                return {**candidate, 'storedSize': stat.st_size, 'storedMtimeNs': stat.st_mtime_ns}
        return None


def walk_files(root):
    """Every entry under root; symlinked folders are never entered (os.walk does not follow them)."""
    for directory, folders, files in os.walk(root):
        folders.sort()
        for name in sorted(files):
            yield os.path.join(directory, name)


def is_zip(path):
    return path.lower().endswith('.zip')


def regular(stat):
    return stat_module.S_ISREG(stat.st_mode)


def inside(path, root):
    """path resolves inside root (no symlink or junction leads out of it)."""
    real, base = os.path.realpath(path), os.path.realpath(root)
    return os.path.normcase(real).startswith(os.path.normcase(base.rstrip(os.sep) + os.sep))


def check_file(index, path):
    stat = os.lstat(path)
    if stat.st_size not in index.sizes:
        return None, stat
    matched = index.match(stat.st_size, sha256_file(path))
    if matched and os.path.samestat(stat, os.stat(matched['path'])):
        return None, stat  # the "Viewer copy" is this very file through another path
    return matched, stat


def check_zip(index, path):
    """(every entry matched, unmatched entry names)."""
    unmatched = []
    with zipfile.ZipFile(path) as archive:
        for info in archive.infolist():
            if info.is_dir():
                continue
            matched = None
            if info.file_size in index.sizes:
                with archive.open(info) as entry:
                    matched = index.match(info.file_size, sha256_stream(entry.read))
            if not matched:
                unmatched.append(info.filename)
    return not unmatched, unmatched


def leftovers_plan(storage, index, log=print):
    drop = os.path.join(storage, 'imports', 'datasets')
    plan = {'storage': storage, 'createdAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'remove': [], 'keep': [], 'emptyFolders': []}
    for name in sorted(os.listdir(drop)):
        entry = os.path.join(drop, name)
        top = os.lstat(entry)
        if not (regular(top) or stat_module.S_ISDIR(top.st_mode)):
            plan['keep'].append({'path': entry, 'kind': 'not-regular', 'size': top.st_size, 'mtimeNs': top.st_mtime_ns})
            continue
        if regular(top) and is_zip(entry):
            # ZIPs are only reported, never deleted: their per-entry witnesses cannot be rechecked at apply time.
            log(f'zip {name}')
            complete, unmatched = check_zip(index, entry)
            plan['keep'].append({'path': entry, 'kind': 'zip', 'size': top.st_size, 'mtimeNs': top.st_mtime_ns, 'allEntriesInViewer': complete,
                                 **({'unmatchedEntries': len(unmatched), 'examples': unmatched[:20]} if unmatched else {})})
            continue
        files = [entry] if regular(top) else list(walk_files(entry))
        for number, path in enumerate(files, 1):
            if number % 200 == 0:
                log(f'{name}: {number}/{len(files)}')
            stat = os.lstat(path)
            if not regular(stat):
                plan['keep'].append({'path': path, 'kind': 'not-regular', 'size': stat.st_size, 'mtimeNs': stat.st_mtime_ns})
                continue
            if is_zip(path):  # nested ZIPs are report-only too, even with a whole-file witness
                plan['keep'].append({'path': path, 'kind': 'zip', 'size': stat.st_size, 'mtimeNs': stat.st_mtime_ns})
                continue
            if os.path.basename(path).lower() in JUNK:
                plan['remove'].append({'path': path, 'kind': 'os-cache', 'size': stat.st_size, 'mtimeNs': stat.st_mtime_ns})
                continue
            matched, stat = check_file(index, path)
            item = {'path': path, 'kind': 'file', 'size': stat.st_size, 'mtimeNs': stat.st_mtime_ns}
            if matched:
                plan['remove'].append({**item, 'stored': matched})
            else:
                plan['keep'].append(item)
        if not regular(top):
            plan['emptyFolders'].append(entry)
    return plan


def apply_plan(plan, log=print):
    """Delete what the reviewed plan marked removable, inside its drop folder only, after rechecking each file."""
    drop, datasets = os.path.join(plan['storage'], 'imports', 'datasets'), os.path.join(plan['storage'], 'datasets')
    removed, removed_bytes, refused = 0, 0, []
    for number, item in enumerate(plan['remove'], 1):
        if number % 200 == 0:
            log(f'{number}/{len(plan["remove"])}: removed {removed}, refused {len(refused)}')
        path = item['path']
        try:
            stat = os.lstat(path)
        except FileNotFoundError:
            continue
        stored = item.get('stored')
        ok = (item['kind'] in ('file', 'os-cache') and not is_zip(path) and regular(stat) and inside(path, drop)
              and (item['kind'] != 'os-cache' or os.path.basename(path).lower() in JUNK)
              and stat.st_size == item['size'] and stat.st_mtime_ns == item['mtimeNs'])
        if item['kind'] == 'file':
            ok = ok and bool(stored)
            if ok:
                try:
                    kept = os.lstat(stored['path'])
                    ok = (regular(kept) and inside(stored['path'], datasets) and not os.path.samestat(stat, kept)
                          and kept.st_size == stored['storedSize'] and kept.st_mtime_ns == stored['storedMtimeNs'])
                except FileNotFoundError:
                    ok = False
            # Re-hash both right before the delete: equal size and mtime do not prove equal bytes.
            ok = ok and sha256_file(path) == sha256_file(stored['path'])
        if not ok:
            refused.append(path)
            continue
        os.remove(path)
        removed += 1
        removed_bytes += item['size']
    # Folders: only real folders inside the drop folder that are now empty, deepest first; the drop folder itself stays.
    for root in plan['emptyFolders']:
        if os.path.islink(root) or not os.path.isdir(root) or not inside(root, drop):
            continue
        for directory, _, _ in sorted(os.walk(root, topdown=False), key=lambda item: -len(item[0])):
            try:
                os.rmdir(directory)
            except OSError:
                pass
    log(f'removed {removed} files ({removed_bytes} bytes); refused {len(refused)}')
    for path in refused:
        log(f'refused: {path}')
    return removed, refused


def y_report(source, index, log=print):
    folders = {}  # folder -> [matched, unmatched, junk, bytes]
    for number, path in enumerate(walk_files(source), 1):
        if number % 1000 == 0:
            log(f'{number} files')
        folder = os.path.dirname(path)
        try:
            if os.path.basename(path).lower() in JUNK:
                verdict, size = 'junk', os.path.getsize(path)
            else:
                matched, stat = check_file(index, path)
                verdict, size = ('matched' if matched else 'unmatched'), stat.st_size
        except OSError:
            verdict, size = 'unmatched', 0
        while True:  # roll the file up into every ancestor up to the source root
            counts = folders.setdefault(folder, {'matched': 0, 'unmatched': 0, 'junk': 0, 'bytes': 0, 'matchedBytes': 0})
            counts[verdict] += 1
            counts['bytes'] += size
            if verdict == 'matched':
                counts['matchedBytes'] += size
            if os.path.normcase(folder) == os.path.normcase(source) or os.path.dirname(folder) == folder:
                break
            folder = os.path.dirname(folder)
    full = sorted(path for path, counts in folders.items() if counts['matched'] and not counts['unmatched'])
    # Report only the highest fully duplicated folders: a parent that qualifies covers its children.
    top = [path for path in full if not any(path != other and path.startswith(other + os.sep) for other in full)]
    # Mixed folders at the first two levels (for Y:/Drone_Jobs/Jobs/Clients: client and job).
    depth = lambda path: len(os.path.relpath(path, source).split(os.sep))
    partial = sorted(path for path, counts in folders.items() if counts['matched'] and counts['unmatched']
                     and os.path.normcase(path) != os.path.normcase(source) and depth(path) <= 2)
    return {'source': source, 'createdAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
            'fullyDuplicated': [{'path': path, **folders[path]} for path in top],
            'partlyDuplicated': [{'path': path, **folders[path]} for path in partial],
            'totals': folders.get(source)}


def gb(value):
    return f'{value / 1e9:.2f} GB'


def write_outputs(out, name, data, markdown):
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, f'{name}.json'), 'w', encoding='utf-8') as handle:
        json.dump(data, handle, indent=1)
    with open(os.path.join(out, f'{name}.md'), 'w', encoding='utf-8') as handle:
        handle.write(markdown)


def leftovers_markdown(plan):
    lines = ['# Import leftovers: dry run', '', f'Created {plan["createdAt"]}. Nothing was deleted.', '',
             f'Removable (verified in the Viewer): {len(plan["remove"])} items, {gb(sum(i["size"] for i in plan["remove"]))}',
             f'Kept (no verified Viewer copy): {len(plan["keep"])} items, {gb(sum(i["size"] for i in plan["keep"]))}', '']
    by_top = {}
    for verdict in ('remove', 'keep'):
        for item in plan[verdict]:
            relative = os.path.relpath(item['path'], os.path.join(plan['storage'], 'imports', 'datasets'))
            top = relative.split(os.sep)[0]
            slot = by_top.setdefault(top, {'remove': [0, 0], 'keep': [0, 0], 'keptExamples': []})
            slot[verdict][0] += 1
            slot[verdict][1] += item['size']
            if verdict == 'keep' and len(slot['keptExamples']) < 10:
                slot['keptExamples'].append(relative + (f' ({item["unmatchedEntries"]} entries not in the Viewer)' if 'unmatchedEntries' in item else ''))
    lines += ['| Entry | Removable | Kept |', '|---|---|---|']
    for top, slot in sorted(by_top.items()):
        lines.append(f'| {top} | {slot["remove"][0]} files, {gb(slot["remove"][1])} | {slot["keep"][0]} files, {gb(slot["keep"][1])} |')
    for top, slot in sorted(by_top.items()):
        if slot['keptExamples']:
            lines += ['', f'Kept in {top} (first 10):'] + [f'- {example}' for example in slot['keptExamples']]
    return '\n'.join(lines) + '\n'


def y_markdown(report):
    lines = ['# Folders fully duplicated in the Viewer', '', f'Source: {report["source"]}. Created {report["createdAt"]}. Read only; nothing was deleted.', '',
             'Every file in these folders has a byte-identical (SHA-256) copy in a finalized Viewer dataset, and that copy was hashed too. '
             'Thumbs.db and desktop.ini are ignored.', '', '| Folder | Files | Size |', '|---|---|---|']
    for item in report['fullyDuplicated']:
        lines.append(f'| {os.path.relpath(item["path"], report["source"])} | {item["matched"]} | {gb(item["bytes"])} |')
    lines += ['', f'Total: {gb(sum(i["bytes"] for i in report["fullyDuplicated"]))}', '', '## Partly duplicated', '',
              'Some files are in the Viewer, others are not (often videos, edits or processing output).', '',
              '| Folder | In Viewer | Not in Viewer | In Viewer size |', '|---|---|---|---|']
    for item in report['partlyDuplicated']:
        lines.append(f'| {os.path.relpath(item["path"], report["source"])} | {item["matched"]} | {item["unmatched"]} | {gb(item["matchedBytes"])} |')
    return '\n'.join(lines) + '\n'


def self_test():
    root = tempfile.mkdtemp(prefix='originals-cleanup-')
    try:
        storage, source = os.path.join(root, 'Storage'), os.path.join(root, 'Jobs')
        drop = os.path.join(storage, 'imports', 'datasets')

        def write(path, body):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, 'wb') as handle:
                handle.write(body)

        photos = {'flight/a.jpg': b'photo a', 'flight/b.jpg': b'photo b'}
        for relative, body in photos.items():
            write(os.path.join(storage, 'datasets', 'd1', 'job', relative), body)
            write(os.path.join(drop, 'job', relative), body)
            write(os.path.join(source, 'Client A', 'Job 1', relative), body)
        write(os.path.join(drop, 'job', 'flight', 'Thumbs.db'), b'cache')
        write(os.path.join(drop, 'job', 'flight', 'c.jpg'), b'never imported')
        write(os.path.join(drop, 'changed', 'a.jpg'), b'photo A')  # same size, different bytes
        write(os.path.join(source, 'Client A', 'Job 2', 'a.jpg'), b'photo a')
        write(os.path.join(source, 'Client A', 'Job 2', 'video.mp4'), b'not in viewer')
        with zipfile.ZipFile(os.path.join(drop, 'backup.zip'), 'w') as archive:
            archive.writestr('a.jpg', b'photo a')
        with zipfile.ZipFile(os.path.join(drop, 'partial.zip'), 'w') as archive:
            archive.writestr('a.jpg', b'photo a')
            archive.writestr('extra.txt', b'not in viewer')
        stored_b = os.path.join(storage, 'datasets', 'd1', 'job', 'flight', 'b.jpg')
        os.makedirs(os.path.join(drop, 'alias'))
        os.link(stored_b, os.path.join(drop, 'alias', 'b.jpg'))  # the Viewer copy itself under another name
        try:  # a top-level link into the dataset store
            os.symlink(os.path.join(storage, 'datasets', 'd1'), os.path.join(drop, 'link'), target_is_directory=True)
            linked = True
        except OSError:
            linked = False  # no symlink permission (Windows without developer mode)
        db = os.path.join(root, 'viewer.sqlite')
        connection = sqlite3.connect(db)
        connection.executescript("""CREATE TABLE datasets(id TEXT, display_name TEXT, status TEXT, root_key TEXT, relative_path TEXT);
            CREATE TABLE dataset_files(dataset_id TEXT, relative_path TEXT, byte_size INTEGER, sha256 TEXT);
            INSERT INTO datasets VALUES('d1','Example','finalized','datasets','d1');""")
        for relative, body in photos.items():
            connection.execute('INSERT INTO dataset_files VALUES(?,?,?,?)', ('d1', f'job/{relative}', len(body), hashlib.sha256(body).hexdigest()))
        connection.commit(); connection.close()

        index = ViewerIndex(db, storage)
        plan = leftovers_plan(storage, index, log=lambda *_: None)
        removable = {os.path.relpath(item['path'], drop) for item in plan['remove']}
        kept = {os.path.relpath(item['path'], drop) for item in plan['keep']}
        assert removable == {os.path.join('job', 'flight', 'a.jpg'), os.path.join('job', 'flight', 'b.jpg'), os.path.join('job', 'flight', 'Thumbs.db')}, removable
        assert kept == {os.path.join('job', 'flight', 'c.jpg'), os.path.join('changed', 'a.jpg'), 'partial.zip', 'backup.zip', os.path.join('alias', 'b.jpg')} | ({'link'} if linked else set()), kept
        assert len(os.listdir(drop)) == 5 + linked, 'the dry run deletes nothing'

        # A leftover that changes after the dry run is refused at apply time, and so is one whose
        # Viewer copy changed bytes while keeping its size and mtime.
        write(os.path.join(drop, 'job', 'flight', 'b.jpg'), b'photo B!')
        stored_a = os.path.join(storage, 'datasets', 'd1', 'job', 'flight', 'a.jpg')
        before = os.stat(stored_a)
        write(stored_a, b'photo A')
        os.utime(stored_a, ns=(before.st_atime_ns, before.st_mtime_ns))
        # A plan edited after review cannot reach outside the drop folder, a ZIP, or a link.
        outside = {'path': stored_b, 'kind': 'file', 'size': 7, 'mtimeNs': os.stat(stored_b).st_mtime_ns, 'stored': {'path': stored_b, 'storedSize': 7, 'storedMtimeNs': os.stat(stored_b).st_mtime_ns}}
        zipped = {'path': os.path.join(drop, 'backup.zip'), 'kind': 'zip', 'size': os.path.getsize(os.path.join(drop, 'backup.zip')), 'mtimeNs': os.stat(os.path.join(drop, 'backup.zip')).st_mtime_ns}
        plan['remove'] += [outside, zipped]
        if linked:
            through = os.path.join(drop, 'link', 'job', 'flight', 'b.jpg')
            plan['remove'].append({**outside, 'path': through})
        removed, refused = apply_plan(plan, log=lambda *_: None)
        assert stored_b in refused and zipped['path'] in refused and (not linked or through in refused), refused
        refused = [path for path in refused if path not in (stored_b, zipped['path']) and not (linked and path == through)]
        assert removed == 1 and sorted(refused) == sorted([os.path.join(drop, 'job', 'flight', 'a.jpg'), os.path.join(drop, 'job', 'flight', 'b.jpg')]), (removed, refused)
        assert sorted(os.listdir(os.path.join(drop, 'job', 'flight'))) == ['a.jpg', 'b.jpg', 'c.jpg']
        write(stored_a, b'photo a')
        assert os.path.exists(os.path.join(drop, 'backup.zip')) and os.path.exists(os.path.join(drop, 'partial.zip')), 'ZIPs are never deleted'
        assert os.path.exists(os.path.join(drop, 'alias', 'b.jpg'))
        assert sorted(os.listdir(os.path.join(storage, 'datasets', 'd1', 'job', 'flight'))) == ['a.jpg', 'b.jpg'], 'the Viewer copies are untouched'

        report = y_report(source, ViewerIndex(db, storage), log=lambda *_: None)
        assert [os.path.relpath(item['path'], source) for item in report['fullyDuplicated']] == [os.path.join('Client A', 'Job 1')], report['fullyDuplicated']
        assert [os.path.relpath(item['path'], source) for item in report['partlyDuplicated']] == ['Client A', os.path.join('Client A', 'Job 2')], report['partlyDuplicated']
        assert os.path.exists(os.path.join(source, 'Client A', 'Job 1', 'flight', 'a.jpg')), 'the report never deletes'
        # A nested ZIP is report-only even when the Viewer holds the same whole file (review reproducer).
        nested = os.path.join(root, 'nested')
        write(os.path.join(nested, 'Storage', 'imports', 'datasets', 'job', 'backup.zip'), b'zip bytes')
        write(os.path.join(nested, 'Storage', 'datasets', 'd1', 'backup.zip'), b'zip bytes')
        ndb = os.path.join(nested, 'viewer.sqlite'); connection = sqlite3.connect(ndb)
        connection.executescript("""CREATE TABLE datasets(id TEXT, display_name TEXT, status TEXT, root_key TEXT, relative_path TEXT);
            CREATE TABLE dataset_files(dataset_id TEXT, relative_path TEXT, byte_size INTEGER, sha256 TEXT);
            INSERT INTO datasets VALUES('d1','Example','finalized','datasets','d1');""")
        connection.execute('INSERT INTO dataset_files VALUES(?,?,?,?)', ('d1', 'backup.zip', 9, hashlib.sha256(b'zip bytes').hexdigest()))
        connection.commit(); connection.close()
        nested_storage = os.path.join(nested, 'Storage')
        nested_plan = leftovers_plan(nested_storage, ViewerIndex(ndb, nested_storage), log=lambda *_: None)
        assert not nested_plan['remove'] and [item['kind'] for item in nested_plan['keep']] == ['zip'], nested_plan
        forced = {**nested_plan['keep'][0], 'kind': 'file', 'stored': {'path': os.path.join(nested_storage, 'datasets', 'd1', 'backup.zip'), 'storedSize': 9,
                  'storedMtimeNs': os.stat(os.path.join(nested_storage, 'datasets', 'd1', 'backup.zip')).st_mtime_ns}}
        assert apply_plan({**nested_plan, 'remove': [forced]}, log=lambda *_: None) == (0, [forced['path']])
        assert os.path.exists(forced['path']), 'a ZIP is never deleted, even from an edited plan'

        # An edited plan cannot call a unique photo an OS cache file to skip its witness (review reproducer).
        unique = os.path.join(drop, 'photo.jpg'); write(unique, b'unique photo, no witness')
        st = os.stat(unique)
        assert apply_plan({'storage': storage, 'remove': [{'path': unique, 'kind': 'os-cache', 'size': st.st_size, 'mtimeNs': st.st_mtime_ns}], 'emptyFolders': []},
                          log=lambda *_: None) == (0, [unique])
        assert os.path.exists(unique)

        # A row whose hash is still pending is never a witness.
        connection = sqlite3.connect(ndb)
        connection.execute("ALTER TABLE dataset_files ADD COLUMN hash_state TEXT NOT NULL DEFAULT 'verified'")
        assert ViewerIndex(ndb, nested_storage).by_key, 'a verified row is indexed'
        connection.execute("UPDATE dataset_files SET hash_state = 'pending'"); connection.commit(); connection.close()
        assert not ViewerIndex(ndb, nested_storage).by_key, 'a pending row is ignored'
        print('self-test passed')
    finally:
        shutil.rmtree(root, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('command', choices=['leftovers', 'y-report', 'self-test'])
    parser.add_argument('--storage', help='Viewer storage root (contains datasets/ and imports/)')
    parser.add_argument('--db', help='viewer.sqlite (read only)')
    parser.add_argument('--source', help='y-report: folder tree to compare')
    parser.add_argument('--out', help='folder for the JSON and Markdown reports')
    parser.add_argument('--apply', action='store_true', help='leftovers: delete what --plan marked removable')
    parser.add_argument('--plan', help='leftovers --apply: the reviewed plan.json from the dry run')
    args = parser.parse_args()
    if args.command == 'self-test':
        return self_test()
    if args.command == 'leftovers' and args.apply:
        if not args.plan:
            parser.error('--apply needs --plan from a reviewed dry run')
        with open(args.plan, encoding='utf-8') as handle:
            plan = json.load(handle)
        apply_plan(plan, log=lambda message: print(message, file=sys.stderr))
        return
    if not (args.storage and args.db and args.out):
        parser.error('--storage, --db and --out are required')
    index = ViewerIndex(args.db, args.storage)
    log = lambda message: print(message, file=sys.stderr, flush=True)
    if args.command == 'leftovers':
        plan = leftovers_plan(args.storage, index, log)
        write_outputs(args.out, 'leftovers-plan', plan, leftovers_markdown(plan))
    else:
        if not args.source:
            parser.error('y-report needs --source')
        report = y_report(args.source, index, log)
        write_outputs(args.out, 'y-duplicates', report, y_markdown(report))


if __name__ == '__main__':
    main()
