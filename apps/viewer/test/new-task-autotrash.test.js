'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StorageManager } = require('../server/storageManager');
const { openDatabase } = require('../server/database');
const { ProcessingRepository } = require('../server/processingRepository');
const { trashAbandonedNewTaskDatasets, restoreContainerTrash, purgeContainerTrash, trashProjectTree, trashTaskTree } = require('../server/containerLifecycle');
const { purgeExpiredTrash, applyStorageMutation, reconcileStorageMutations } = require('../server/storageLifecycle');

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const hoursAgo = hours => new Date(Date.now() - hours * 3600_000).toISOString();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'new-task-autotrash-'));
  const config = { datasetsMount: path.join(root, 'datasets'), modelsMount: path.join(root, 'models'), cacheMount: path.join(root, 'cache'), trashMount: path.join(root, 'trash'), datasetImportMount: path.join(root, 'imports'), storageReserveBytes: 0, storageReservePercent: 0 };
  Object.values(config).filter(value => typeof value === 'string').forEach(dir => fs.mkdirSync(dir, { recursive: true }));
  const database = openDatabase(path.join(root, 'viewer.sqlite'));
  const processing = new ProcessingRepository(database), storage = new StorageManager(config);
  const project = processing.createProject({ displayName: 'Example project' });
  const provider = processing.upsertProvider({ type: 'nodeodm', displayName: 'Example node', endpoint: 'http://127.0.0.1:3000', enabled: true });
  processing.updateProviderCapabilities(provider.id, { capabilities: { engine: 'odm', engineVersion: '3.5.6', options: [{ name: 'dsm', type: 'bool', value: false }] }, fingerprint: 'fp', health: 'healthy' });
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const age = (id, hours) => database.prepare('UPDATE datasets SET created_at=?,updated_at=? WHERE id=?').run(hoursAgo(hours), hoursAgo(hours), id);
  const ageTask = (id, hours) => database.prepare('UPDATE processing_tasks SET created_at=?,updated_at=? WHERE id=?').run(hoursAgo(hours), hoursAgo(hours), id);
  const photoPath = dataset => path.join(config.datasetsMount, dataset.relativePath, 'a.jpg');
  // A finalized managed source with one photo. payload: the import operation that created it (null: none).
  const source = (displayName, { payload = { rawPhotoCopy: true, moveSources: true, newTaskSource: true }, input = {} } = {}) => {
    const dataset = processing.createDataset({ projectId: project.id, displayName, sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets', status: 'finalizing', ...input });
    if (dataset.storageMode === 'managed') { fs.mkdirSync(path.dirname(photoPath(dataset)), { recursive: true }); fs.writeFileSync(photoPath(dataset), 'photo'); }
    const finalized = processing.finalizeDataset(dataset.id, [{ relativePath: 'a.jpg', byteSize: 5, sha256: sha256('photo') }], sha256(displayName));
    if (payload) { const t0 = hoursAgo(30); database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:test',NULL,?,?,'succeeded',?,?,?)").run(crypto.randomUUID(), dataset.id, JSON.stringify(payload), t0, t0, t0); }
    // The metadata flag the held 74824e92 relied on, as its copy endpoint wrote it. Eligibility must not depend on it.
    if (payload?.newTaskSource) database.prepare("UPDATE datasets SET metadata_json=json_set(metadata_json,'$.createdByNewTask',json('true')) WHERE id=?").run(dataset.id);
    age(dataset.id, 25);
    return finalized;
  };
  const draftTask = (datasetId, hours = 25) => { const task = processing.createTask({ projectId: project.id, datasetId, displayName: `Task ${crypto.randomUUID().slice(0, 6)}` }); ageTask(task.id, hours); return task; };
  const submit = datasetId => processing.createTaskSubmission({ subject: 'ops:test', submissionId: crypto.randomUUID(), requestHash: crypto.randomBytes(32).toString('hex'), projectId: project.id, datasetId, taskDisplayName: 'Started task', providerId: provider.id, options: { dsm: true }, capabilityFingerprint: 'fp' });
  const sweep = (options = {}) => trashAbandonedNewTaskDatasets(processing, storage, { actor: 'test-maintenance', ...options });
  const audits = action => database.prepare('SELECT entity_id FROM audit_events WHERE action=? ORDER BY entity_id').all(action).map(row => row.entity_id);
  const trashRows = () => database.prepare('SELECT entity_type,entity_id FROM storage_trash').all();
  return { config, database, processing, storage, project, age, ageTask, photoPath, source, draftTask, submit, sweep, audits, trashRows };
}

test('only sources the New task copy workflow created are eligible; legacy and uncertain records stay', t => {
  const f = fixture(t);
  const current = f.source('Current New task source'); f.draftTask(current.id);
  // Legacy raw copy from before the marker, generic metadata claiming New task, an ordinary external adoption, an upload.
  const legacy = f.source('Legacy raw copy', { payload: { rawPhotoCopy: true, moveSources: true } });
  // An existing row whose generic metadata says New task (written before any guard, e.g. by an old metadata PATCH).
  const claimed = f.source('Metadata claim', { payload: null });
  f.database.prepare('UPDATE datasets SET metadata_json=? WHERE id=?').run(JSON.stringify({ createdByNewTask: true, newTask: true, rawPhotoCopy: true }), claimed.id);
  const external = f.source('Adopted external', { payload: { rootKey: 'dataset_import', relativePath: 'flight' }, input: { metadata: {}, storageMode: 'external_reference', rootKey: 'dataset_import' } });
  const upload = f.processing.createDataset({ projectId: f.project.id, displayName: 'Upload', sourceType: 'upload', storageMode: 'managed', rootKey: 'datasets', metadata: { newTask: true } }); f.age(upload.id, 48);
  assert.deepEqual(f.sweep(), [current.id]);
  for (const dataset of [legacy, claimed, external]) assert.equal(f.processing.getDataset(dataset.id).status, 'finalized', dataset.displayName);
  assert.equal(f.processing.getDataset(upload.id).status, 'draft');
});

test('a New task source and its draft task go to the Recycle Bin as one item', t => {
  const f = fixture(t), copied = f.source('Copied source'), task = f.draftTask(copied.id);
  assert.deepEqual(f.sweep(), [copied.id]);
  const container = f.processing.activeTrashForEntity('task', task.id), member = f.processing.activeTrashForEntity('dataset', copied.id);
  assert.equal(f.processing.getDataset(copied.id).status, 'trashed');
  assert.deepEqual(f.processing.listContainerTrashMembers(container.id).map(item => item.id), [member.id], 'the dataset is inside the task item');
  assert.deepEqual(f.audits('dataset.abandoned_new_task_trashed'), [copied.id]);
  assert.deepEqual(f.sweep(), [], 'a second pass finds nothing');
});

test('recent, started, edited or shared New task sources stay', t => {
  const f = fixture(t);
  const recent = f.source('Recent'); f.age(recent.id, 2);
  const started = f.source('Started'); f.submit(started.id);
  const touched = f.source('Draft edited today'); f.draftTask(touched.id, 1);
  const shared = f.source('Two tasks'); f.draftTask(shared.id); f.draftTask(shared.id);
  assert.deepEqual(f.sweep(), []);
  for (const dataset of [recent, started, touched, shared]) assert.equal(f.processing.getDataset(dataset.id).status, 'finalized');
});

test('a failed move of the photos leaves no partial state: the task is back, nothing is in the Recycle Bin', t => {
  const f = fixture(t), copied = f.source('Move fails'), task = f.draftTask(copied.id);
  const move = f.storage.moveExact.bind(f.storage);
  f.storage.moveExact = () => { throw Object.assign(new Error('simulated I/O error'), { code: 'EIO' }); };
  assert.deepEqual(f.sweep(), []);
  assert.equal(f.processing.getTask(task.id).status, 'draft');
  assert.equal(f.processing.getDataset(copied.id).status, 'finalized');
  assert.deepEqual(f.trashRows(), [], 'no Recycle Bin item for the task or the dataset');
  assert.equal(fs.readFileSync(f.photoPath(copied), 'utf8'), 'photo');
  assert.deepEqual(f.audits('dataset.abandoned_new_task_trash_cancelled'), [copied.id]);
  assert.deepEqual(f.processing.pendingStorageMutations(), [], 'no intent left for reconciliation to apply later');
  assert.deepEqual(f.sweep(), [], 'a cancelled source is not tried again');
});

test('a unit interrupted after the photos moved is finished on the next pass', t => {
  const f = fixture(t), copied = f.source('Interrupted'), task = f.draftTask(copied.id);
  const complete = f.processing.completeStorageMutation.bind(f.processing);
  f.processing.completeStorageMutation = () => { throw Object.assign(new Error('worker stopped'), { code: 'SQLITE_BUSY' }); };
  assert.deepEqual(f.sweep(), []);
  f.processing.completeStorageMutation = complete;
  assert.equal(f.processing.getTask(task.id).status, 'archived', 'the unit is open, not undone, because the photos moved');
  assert.deepEqual(f.sweep(), [copied.id], 'the next pass finishes it');
  const container = f.processing.activeTrashForEntity('task', task.id);
  assert.deepEqual(f.processing.listContainerTrashMembers(container.id).map(item => item.entityId), [copied.id]);
});

test('work started after the selection keeps the source: the recheck runs in the committing transaction', t => {
  const f = fixture(t), copied = f.source('Raced'), task = f.draftTask(copied.id);
  const select = f.processing.abandonedNewTaskDatasets.bind(f.processing);
  f.processing.abandonedNewTaskDatasets = (...args) => { const ids = select(...args); f.database.prepare('UPDATE processing_tasks SET updated_at=? WHERE id=?').run(new Date().toISOString(), task.id); return ids; };
  assert.deepEqual(f.sweep(), []);
  assert.equal(f.processing.getTask(task.id).status, 'draft');
  assert.deepEqual(f.trashRows(), []);
});

test('moved-in photos of an auto-trashed source are never purged by retention; a restored source stays', t => {
  const f = fixture(t), copied = f.source('Only copy'), task = f.draftTask(copied.id);
  assert.deepEqual(f.sweep(), [copied.id]);
  const container = f.processing.activeTrashForEntity('task', task.id);
  f.database.prepare('UPDATE storage_trash SET purge_after=? WHERE permanently_deleted_at IS NULL').run(hoursAgo(1));
  assert.equal(f.processing.expiredTrash().some(item => item.id === container.id), false, 'retention does not select it');
  purgeExpiredTrash(f.processing, f.storage, { actor: 'test-retention' });
  const kept = f.processing.getTrash(f.processing.activeTrashForEntity('dataset', copied.id).id);
  assert.equal(kept.permanentlyDeletedAt, null);
  assert.equal(fs.readFileSync(path.join(f.config.trashMount, kept.relativePath, 'a.jpg'), 'utf8'), 'photo', 'the only copy is still in the Recycle Bin');
  assert.ok(restoreContainerTrash(f.processing, f.storage, container.id, 'ops:staff'), 'a person can restore it');
  assert.equal(fs.readFileSync(f.photoPath(copied), 'utf8'), 'photo');
  f.age(copied.id, 48); f.ageTask(task.id, 48);
  assert.deepEqual(f.sweep(), [], 'a restored source is not trashed again');
});

// Leaves the unit open the way a stopped worker does: the photos moved, the journal not yet completed.
function interruptCompletion(f) {
  const complete = f.processing.completeStorageMutation.bind(f.processing);
  f.processing.completeStorageMutation = () => { throw Object.assign(new Error('worker stopped'), { code: 'SQLITE_BUSY' }); };
  assert.deepEqual(f.sweep(), []);
  f.processing.completeStorageMutation = complete;
}

test('an unfinished unit is hidden from the Recycle Bin and cannot be restored or purged until it settles; then restore works', t => {
  const f = fixture(t), copied = f.source('Open unit'), task = f.draftTask(copied.id);
  interruptCompletion(f);
  const container = f.processing.activeTrashForEntity('task', task.id);
  assert.ok(container, 'the task item exists while the unit is open');
  assert.equal(f.processing.listTrash().some(item => item.id === container.id), false, 'not listed');
  assert.equal(f.processing.listTrashPage({}).items.some(item => item.id === container.id), false, 'not listed (paged)');
  assert.equal(restoreContainerTrash(f.processing, f.storage, container.id, 'ops:staff'), null, 'an ordinary restore is refused');
  assert.equal(f.processing.getTask(task.id).status, 'archived');
  assert.equal(purgeContainerTrash(f.processing, f.storage, container.id, 'ops:staff'), null, 'an ordinary purge is refused');
  assert.equal(f.processing.getTrash(container.id).permanentlyDeletedAt, null);
  assert.deepEqual(f.sweep(), [copied.id], 'the next pass settles it');
  assert.ok(f.processing.listTrash().some(item => item.id === container.id), 'listed once complete');
  assert.ok(restoreContainerTrash(f.processing, f.storage, container.id, 'ops:staff'), 'the ordinary restore works');
  assert.equal(f.processing.getTask(task.id).status, 'draft');
  assert.equal(f.processing.getDataset(copied.id).status, 'finalized');
  assert.equal(fs.readFileSync(f.photoPath(copied), 'utf8'), 'photo');
});

test('a retired or changed task item aborts the unit cleanly: the source stays its own Recycle Bin item', t => {
  const f = fixture(t);
  const retired = f.source('Retired container'), retiredTask = f.draftTask(retired.id);
  const changed = f.source('Changed container'), changedTask = f.draftTask(changed.id);
  interruptCompletion(f);
  const retiredItem = f.processing.activeTrashForEntity('task', retiredTask.id), changedItem = f.processing.activeTrashForEntity('task', changedTask.id);
  // Out-of-band changes while the units are open: one task item retired, another given a foreign member.
  f.database.prepare('UPDATE storage_trash SET permanently_deleted_at=? WHERE id=?').run(new Date().toISOString(), retiredItem.id);
  const foreign = f.processing.createDataset({ projectId: f.project.id, displayName: 'Foreign', sourceType: 'upload', storageMode: 'managed', rootKey: 'datasets' });
  const foreignTrash = crypto.randomUUID();
  f.database.prepare("INSERT INTO storage_trash(id,entity_type,entity_id,root_key,relative_path,byte_size,purge_after,created_by,created_at,original_status) VALUES (?,'dataset',?,'trash','',0,?,?,?,'draft')").run(foreignTrash, foreign.id, hoursAgo(-24 * 30), 'test', new Date().toISOString());
  f.database.prepare('INSERT INTO container_trash_members(container_trash_id,member_trash_id,entity_type,entity_id,created_at) VALUES (?,?,?,?,?)').run(changedItem.id, foreignTrash, 'dataset', foreign.id, new Date().toISOString());
  assert.deepEqual(f.sweep(), [], 'neither unit finishes into a retired or changed item');
  for (const [dataset, item] of [[retired, retiredItem], [changed, changedItem]]) {
    const own = f.processing.activeTrashForEntity('dataset', dataset.id);
    assert.ok(own, `${dataset.displayName}: the source is still in the Recycle Bin as its own item`);
    assert.deepEqual(f.database.prepare('SELECT 1 FROM container_trash_members WHERE member_trash_id=?').all(own.id), [], 'not attached to the task item');
    assert.equal(f.processing.listTrash().some(entry => entry.id === own.id), true, 'and visible there once the unit is settled');
    assert.ok(item);
  }
  assert.deepEqual(f.audits('dataset.abandoned_new_task_trash_aborted'), [retired.id, changed.id].sort());
  assert.deepEqual(f.database.prepare('SELECT member_trash_id FROM container_trash_members WHERE container_trash_id=?').all(changedItem.id).map(row => row.member_trash_id), [foreignTrash], 'the foreign member is untouched');
});

test('a new run on a source whose unit is still open is refused, so an accepted source stays available', t => {
  const f = fixture(t), copied = f.source('Open source'); f.draftTask(copied.id);
  interruptCompletion(f);
  assert.throws(() => f.submit(copied.id), /submission dependencies are unavailable/, 'no submission while the source is being moved to the Recycle Bin');
  assert.equal(f.database.prepare('SELECT COUNT(*) n FROM processing_attempts WHERE dataset_id=?').get(copied.id).n, 0);
});

test('moved-in photos stay out of retention for an older Viewer too (downgrade)', t => {
  const f = fixture(t);
  const grouped = f.source('With task'), task = f.draftTask(grouped.id);
  const alone = f.source('Without task');
  interruptCompletion(f);
  // The second source has no task, so it becomes its own Recycle Bin item; both units resume from the interruption.
  assert.deepEqual(f.sweep().sort(), [grouped.id, alone.id].sort());
  // The retention query of the Viewer before #882 (main 96ddaaf6), verbatim, run 60 days from now.
  const olderRetention = f.database.prepare('SELECT * FROM storage_trash t WHERE permanently_deleted_at IS NULL AND (purge_after<=? OR purge_started_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM container_trash_members m WHERE m.member_trash_id=t.id)');
  assert.deepEqual(olderRetention.all(new Date(Date.now() + 60 * 86400_000).toISOString()), [], 'nothing auto-trashed is due for an older worker');
  const container = f.processing.activeTrashForEntity('task', task.id);
  assert.ok(restoreContainerTrash(f.processing, f.storage, container.id, 'ops:staff'), 'a person can still restore it');
});

test('a project with an open unit is not trashed and its items are not re-parented until the unit settles', t => {
  const f = fixture(t), copied = f.source('Open in project'), task = f.draftTask(copied.id);
  interruptCompletion(f);
  const taskItem = f.processing.activeTrashForEntity('task', task.id);
  assert.throws(() => trashProjectTree(f.processing, f.storage, f.project.id, 'ops:staff'), { code: 'project_not_trashable' }, 'whole-project trash waits');
  assert.equal(f.processing.getProject(f.project.id).status, 'active');
  assert.equal(f.processing.activeTrashForEntity('project', f.project.id), null);
  const other = f.processing.createDataset({ projectId: f.project.id, displayName: 'Other', sourceType: 'upload', storageMode: 'managed', rootKey: 'datasets' });
  const otherItem = crypto.randomUUID();
  f.database.prepare("INSERT INTO storage_trash(id,entity_type,entity_id,root_key,relative_path,byte_size,purge_after,created_by,created_at,original_status) VALUES (?,'dataset',?,'trash','',0,?,?,?,'draft')").run(otherItem, other.id, hoursAgo(-24 * 30), 'test', new Date().toISOString());
  assert.equal(f.processing.addContainerTrashMember(taskItem.id, otherItem), null, 'nothing joins the open task item');
  assert.equal(f.processing.addContainerTrashMember(otherItem, taskItem.id), null, 'the open task item joins nothing');
  assert.deepEqual(f.database.prepare('SELECT * FROM container_trash_members').all(), []);
  assert.deepEqual(f.sweep(), [copied.id], 'the unit settles');
  const projectItem = trashProjectTree(f.processing, f.storage, f.project.id, 'ops:staff');
  assert.ok(projectItem, 'whole-project trash works once settled');
  assert.equal(f.processing.getProject(f.project.id).status, 'archived');
});

test('trashing the project later never shortens the keep-until-deleted deadline of moved-in photos', t => {
  const f = fixture(t), copied = f.source('Settled then project'), task = f.draftTask(copied.id);
  assert.deepEqual(f.sweep(), [copied.id]);
  const projectItem = trashProjectTree(f.processing, f.storage, f.project.id, 'ops:staff');
  assert.ok(projectItem);
  const photo = path.join(f.config.trashMount, f.processing.activeTrashForEntity('dataset', copied.id).relativePath, 'a.jpg');
  // An older worker (main 96ddaaf6) at +60 days: its retention query, verbatim, picks due roots and purges each with
  // everything under it, without looking at the children's own deadlines.
  const later = new Date(Date.now() + 60 * 86400_000).toISOString();
  const olderRetention = f.database.prepare('SELECT * FROM storage_trash t WHERE permanently_deleted_at IS NULL AND (purge_after<=? OR purge_started_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM container_trash_members m WHERE m.member_trash_id=t.id)');
  for (const root of olderRetention.all(later)) assert.ok(purgeContainerTrash(f.processing, f.storage, root.id, 'older-retention') || root.entity_type === 'dataset');
  assert.equal(fs.existsSync(photo) && fs.readFileSync(photo, 'utf8'), 'photo', 'the moved-in photo still exists after old-style root retention');
  const keep = '9999-12-31T23:59:59.999Z';
  for (const [kind, id] of [['dataset', copied.id], ['task', task.id], ['project', f.project.id]])
    assert.equal(f.processing.activeTrashForEntity(kind, id).purgeAfter, keep, `${kind} item keeps the moved-in photos`);
  assert.deepEqual(olderRetention.all(later), [], 'no root is due, for this or an older Viewer');
  assert.equal(f.processing.expiredTrash(Date.parse(later)).length, 0);
});

test('a draft task cannot take a source between the sweep committing its intent and the photos moving', t => {
  const f = fixture(t), copied = f.source('Draft in the interval'), task = f.draftTask(copied.id);
  const unit = f.processing.beginAbandonedNewTaskTrash(copied.id, hoursAgo(24), 'test-maintenance');
  assert.ok(unit, 'the unit is open: task item and dataset intent committed, photos not moved yet');
  assert.equal(f.processing.getDataset(copied.id).status, 'finalized');
  assert.throws(() => f.processing.createTask({ projectId: f.project.id, datasetId: copied.id, displayName: 'Late draft' }), { code: 'invalid_project_or_dataset' });
  assert.throws(() => f.processing.createTaskDraft({ subject: 'ops:staff', submissionId: crypto.randomUUID(), requestHash: 'h', projectId: f.project.id, datasetId: copied.id, displayName: 'Late draft' }), { code: 'invalid_project_or_dataset' });
  assert.deepEqual(f.sweep(), [copied.id], 'the unit settles with its own task only');
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM processing_tasks WHERE dataset_id=?').get(copied.id).n, 1);
  assert.ok(f.processing.activeTrashForEntity('task', task.id));
});

test('when the project is trashed first, the sweep opens no unit in it and the project trash completes', t => {
  const f = fixture(t), copied = f.source('Project first');
  assert.ok(f.processing.trashProject(f.project.id, 'ops:staff'), 'the project root commits first');
  assert.deepEqual(f.sweep(), [], 'no unit opens in a project that is no longer active');
  assert.deepEqual(f.audits('dataset.abandoned_new_task_trash_started'), []);
  assert.equal(f.processing.getDataset(copied.id).status, 'finalized');
  assert.ok(trashProjectTree(f.processing, f.storage, f.project.id, 'ops:staff'), 'the project trash then completes normally');
  assert.equal(f.processing.getDataset(copied.id).status, 'trashed');
});

test('a journal entry the sweep cancelled is never retried', t => {
  const f = fixture(t), copied = f.source('Cancelled then retried'), task = f.draftTask(copied.id);
  const move = f.storage.moveExact.bind(f.storage);
  f.storage.moveExact = () => { throw Object.assign(new Error('simulated I/O error'), { code: 'EIO' }); };
  assert.deepEqual(f.sweep(), []);
  const cancelled = f.database.prepare("SELECT id FROM storage_mutations WHERE entity_id=? AND status='failed' AND error_code='abandoned_new_task_cancelled'").get(copied.id);
  assert.ok(cancelled, 'the cancelled journal entry exists');
  assert.equal(f.processing.retryStorageMutation(cancelled.id, 'ops:staff'), null, 'retry refuses it');
  assert.equal(f.processing.getDataset(copied.id).status, 'finalized');
  assert.equal(f.processing.getTask(task.id).status, 'draft');
  assert.equal(fs.readFileSync(f.photoPath(copied), 'utf8'), 'photo', 'the photos stay in place');
});

test('the documented pre-rollback restore leaves no auto-trashed moved originals for an older image to re-parent', t => {
  const f = fixture(t), copied = f.source('Before rollback'), task = f.draftTask(copied.id);
  assert.deepEqual(f.sweep(), [copied.id]);
  // The RELEASING.md query for Recycle Bin items to restore before rolling back.
  const toRestore = () => f.database.prepare("SELECT t.id, t.entity_type, t.entity_id FROM storage_trash t WHERE t.permanently_deleted_at IS NULL AND t.purge_after='9999-12-31T23:59:59.999Z' AND NOT EXISTS (SELECT 1 FROM container_trash_members m WHERE m.member_trash_id=t.id)").all();
  assert.deepEqual(toRestore().map(row => [row.entity_type, row.entity_id]), [['task', task.id]]);
  for (const row of toRestore()) assert.ok(restoreContainerTrash(f.processing, f.storage, row.id, 'owner'));
  assert.deepEqual(toRestore(), []);
  assert.equal(f.processing.getDataset(copied.id).status, 'finalized', 'an ordinary dataset again, which older images handle normally');
  assert.equal(fs.readFileSync(f.photoPath(copied), 'utf8'), 'photo');
});

// Hermes probe (reviews/gcp882-110d464d-main/probe.cjs), as GREEN expectations. The accepted base's retention query, verbatim:
const BASE_RETENTION_QUERY = 'SELECT * FROM storage_trash t WHERE permanently_deleted_at IS NULL AND (purge_after<=? OR purge_started_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM container_trash_members m WHERE m.member_trash_id=t.id)';
test('the first durable trash row of a sweep unit already carries the keep deadline, so no retention query ever selects it', t => {
  const f = fixture(t), source = f.source('Pending durable retention'), task = f.draftTask(source.id);
  const finish = f.processing.finishAbandonedNewTaskTrash;
  f.processing.finishAbandonedNewTaskTrash = () => null; // interrupted right after the files moved
  assert.deepEqual(f.sweep(), []);
  const [unit] = f.processing.unfinishedAbandonedNewTaskTrash();
  const mutation = f.processing.getStorageMutation(unit.mutationId), item = f.processing.getTrash(mutation.trashId);
  assert.equal(mutation.status, 'complete');
  assert.equal(item.purgeAfter, '9999-12-31T23:59:59.999Z', 'written with the row, not later');
  const at = new Date(Date.now() + 60 * 86400_000).toISOString();
  assert.deepEqual(f.database.prepare(BASE_RETENTION_QUERY).all(at), [], 'the accepted base retention selects nothing');
  f.processing.finishAbandonedNewTaskTrash = finish;
  assert.deepEqual(f.sweep(), [source.id]);
  const group = f.processing.activeTrashForEntity('task', task.id);
  assert.equal(group.purgeAfter, '9999-12-31T23:59:59.999Z');
  assert.ok(restoreContainerTrash(f.processing, f.storage, group.id, 'owner'));
  assert.equal(fs.readFileSync(f.photoPath(source), 'utf8'), 'photo');
});

test('a cancelled sweep unit is never retried, whichever error the journal kept (deterministic or transient)', t => {
  for (const code of ['EIO', 'lifecycle_cross_device']) {
    const f = fixture(t), source = f.source(code), task = f.draftTask(source.id), move = f.storage.moveExact;
    f.storage.moveExact = () => { throw Object.assign(new Error('synthetic move failure'), { code }); };
    assert.deepEqual(f.sweep(), []);
    f.storage.moveExact = move;
    const { mutationId } = JSON.parse(f.database.prepare("SELECT details_json FROM audit_events WHERE action='dataset.abandoned_new_task_trash_cancelled' AND entity_id=?").get(source.id).details_json);
    assert.equal(f.processing.getStorageMutation(mutationId).status, 'failed', code);
    assert.equal(f.processing.getTask(task.id).status, 'draft', code);
    assert.equal(f.processing.retryStorageMutation(mutationId, 'ops:test'), null, `${code}: retry refused`);
    assert.equal(f.processing.getStorageMutation(mutationId).status, 'failed', code);
    assert.equal(f.processing.getDataset(source.id).status, 'finalized', code);
    assert.equal(fs.readFileSync(f.photoPath(source), 'utf8'), 'photo', code);
  }
});

test('an unrelated failed trash journal entry can still be retried', t => {
  const f = fixture(t), source = f.source('Ordinary trash');
  const mutation = f.processing.beginTrashMutation(source.id, 'owner');
  f.database.prepare("UPDATE storage_mutations SET status='failed',error_code='lifecycle_cross_device' WHERE id=?").run(mutation.id);
  assert.equal(f.processing.retryStorageMutation(mutation.id, 'ops:test')?.status, 'intent');
});

// Journal ownership (reviews/gcp882-0e1ddf93-main): cancel only when nothing moved, never adopt, cancelled is terminal.
test('a unit whose photos moved and whose journal later failed is not cancelled; it stays recoverable and finishes after a retry', t => {
  const f = fixture(t), source = f.source('Moved then failed'), task = f.draftTask(source.id), complete = f.processing.completeStorageMutation;
  f.processing.completeStorageMutation = () => { throw Object.assign(new Error('database busy'), { code: 'SQLITE_BUSY' }); };
  assert.deepEqual(f.sweep(), []);
  f.processing.completeStorageMutation = complete;
  const [unit] = f.processing.unfinishedAbandonedNewTaskTrash();
  assert.equal(f.processing.getStorageMutation(unit.mutationId).status, 'fs_applied');
  f.processing.failStorageMutation(unit.mutationId, 'lifecycle_conflict', 'later conflict'); // a later pass marks it failed
  assert.deepEqual(f.sweep(), []);
  assert.equal(f.audits('dataset.abandoned_new_task_trash_cancelled').length, 0, 'not cancelled');
  assert.equal(f.processing.getTask(task.id).status, 'archived', 'task stays in the unit');
  assert.ok(f.processing.getTrash(unit.taskTrashId), 'task item kept');
  const moved = f.processing.getStorageMutation(unit.mutationId);
  assert.equal(fs.readFileSync(path.join(f.config.trashMount, moved.destinationRelativePath, 'a.jpg'), 'utf8'), 'photo');
  assert.equal(f.processing.retryStorageMutation(unit.mutationId, 'ops:test')?.status, 'intent', 'recoverable by retry');
  assert.deepEqual(f.sweep(), [source.id]);
  assert.equal(f.processing.activeTrashForEntity('task', task.id).purgeAfter, '9999-12-31T23:59:59.999Z');
});

test('the sweep never takes over an ordinary trash already in progress for the source', t => {
  const f = fixture(t), source = f.source('Ordinary trash in progress');
  const ordinary = f.processing.beginTrashMutation(source.id, 'owner');
  assert.equal(ordinary.status, 'intent');
  assert.deepEqual(f.sweep(), []);
  assert.equal(f.audits('dataset.abandoned_new_task_trash_started').length, 0, 'no unit opened');
  const after = f.processing.getStorageMutation(ordinary.id);
  assert.equal(after.actor, 'owner'); assert.equal(after.status, 'intent');
});

test('a cancelled unit is terminal: it no longer blocks archiving or trashing the source', t => {
  const f = fixture(t), source = f.source('Cancelled then archived'), task = f.draftTask(source.id), move = f.storage.moveExact;
  f.storage.moveExact = () => { throw Object.assign(new Error('synthetic move failure'), { code: 'lifecycle_cross_device' }); };
  assert.deepEqual(f.sweep(), []);
  f.storage.moveExact = move;
  assert.equal(f.audits('dataset.abandoned_new_task_trash_cancelled').length, 1);
  assert.equal(f.processing.getTask(task.id).status, 'draft');
  assert.equal(f.processing.activeDatasetOperations(source.id), 0, 'not outstanding work');
  f.processing.trashTask(task.id, 'owner');
  assert.equal(f.processing.beginTrashMutation(source.id, 'owner')?.type, 'trash', 'a person can still trash the source');
});

test('a failed journal entry with no error code still counts as active work and stays retryable', t => {
  const f = fixture(t), source = f.source('Failed without a code');
  const mutation = f.processing.beginTrashMutation(source.id, 'owner');
  f.database.prepare("UPDATE storage_mutations SET status='failed',error_code=NULL WHERE id=?").run(mutation.id);
  assert.equal(f.processing.activeDatasetOperations(source.id), 1, 'NULL error code is not mistaken for a cancelled unit');
  assert.equal(f.processing.archiveDataset(source.id), null, 'still blocks archive');
  assert.equal(f.processing.retryStorageMutation(mutation.id, 'ops:test')?.status, 'intent');
});

// A unit opened and left at its committed intent, as between the sweep's transaction and the move.
const openUnit = (f, source) => f.processing.beginAbandonedNewTaskTrash(source.id, hoursAgo(24), 'test-maintenance');

test('a unit whose photos moved and whose journal failed admits no new task, run or submission until it settles', t => {
  const f = fixture(t), source = f.source('Moved then failed, then asked for'), task = f.draftTask(source.id), complete = f.processing.completeStorageMutation;
  f.processing.completeStorageMutation = () => { throw Object.assign(new Error('database busy'), { code: 'SQLITE_BUSY' }); };
  f.sweep(); f.processing.completeStorageMutation = complete;
  const [unit] = f.processing.unfinishedAbandonedNewTaskTrash();
  f.processing.failStorageMutation(unit.mutationId, 'lifecycle_conflict', 'later conflict');
  assert.equal(f.processing.getDataset(source.id).status, 'finalized', 'the set still looks usable');
  assert.throws(() => f.draftTask(source.id), { code: 'invalid_project_or_dataset' });
  assert.throws(() => f.submit(source.id), { code: 'submission_unavailable' });
  // A task already on the set (from before the unit opened) cannot start a run on it either.
  const other = crypto.randomUUID(); f.database.prepare("INSERT INTO processing_tasks(id,project_id,dataset_id,display_name,status,metadata_json,created_at,updated_at) VALUES (?,?,?,'Other','draft','{}',?,?)").run(other, f.project.id, source.id, hoursAgo(1), hoursAgo(1));
  const provider = f.database.prepare('SELECT id FROM processing_providers').get().id;
  assert.throws(() => f.processing.createAttempt({ taskId: other, providerId: provider, options: {} }), /dataset and project must be active and finalized/);
  f.database.prepare('DELETE FROM processing_tasks WHERE id=?').run(other);
  // Still recoverable: the retry finishes the unit, and nothing new was admitted onto the photos it trashed.
  assert.equal(f.processing.retryStorageMutation(unit.mutationId, 'ops:test')?.status, 'intent');
  assert.deepEqual(f.sweep(), [source.id]);
  assert.equal(f.database.prepare("SELECT COUNT(*) n FROM processing_tasks WHERE dataset_id=? AND id<>?").get(source.id, task.id).n, 0);
});

test('an ordinary task delete never runs an open unit\'s journal; the sweep then finishes it', t => {
  const f = fixture(t), source = f.source('Deleted while open'), task = f.draftTask(source.id);
  const unit = openUnit(f, source), before = f.processing.getStorageMutation(unit.mutationId), moves = [], move = f.storage.moveExact;
  f.storage.moveExact = (...args) => { moves.push(args); return move.apply(f.storage, args); };
  assert.throws(() => trashTaskTree(f.processing, f.storage, task.id, 'owner'), { code: 'task_not_trashable' });
  assert.equal(f.processing.beginTrashMutation(source.id, 'owner'), null, 'the dataset delete path is refused too');
  assert.equal(moves.length, 0, 'no file moved');
  assert.ok(fs.existsSync(f.photoPath(source)));
  assert.deepEqual(f.processing.getStorageMutation(unit.mutationId), before, 'journal untouched');
  assert.deepEqual(f.sweep(), [source.id]);
  assert.equal(moves.length, 1);
});

test('cancelling re-checks under the writer lock: a journal a retry changed, or no file check, is not cancelled', t => {
  const f = fixture(t), source = f.source('Cancel exclusivity'), task = f.draftTask(source.id), unit = openUnit(f, source);
  f.processing.failStorageMutation(unit.mutationId, 'lifecycle_conflict', 'move failed');
  assert.equal(f.processing.retryStorageMutation(unit.mutationId, 'ops:other-process')?.status, 'intent'); // after the sweep looked
  assert.equal(f.processing.cancelAbandonedNewTaskTrash(unit, 'test', 'x', { expectStatus: 'failed', untouched: () => true }), false, 'status changed since observed');
  assert.equal(f.processing.cancelAbandonedNewTaskTrash(unit, 'test', 'x', { expectStatus: 'intent' }), false, 'no file check: fail closed');
  assert.equal(f.processing.cancelAbandonedNewTaskTrash(unit, 'test', 'x', { expectStatus: 'intent', untouched: () => false }), false, 'files moved');
  assert.equal(f.audits('dataset.abandoned_new_task_trash_cancelled').length, 0);
  let locked = null;
  assert.equal(f.processing.cancelAbandonedNewTaskTrash(unit, 'test', 'x', { expectStatus: 'intent', untouched: () => { locked = f.database.isTransaction; return true; } }), true);
  assert.equal(locked, true, 'the file check ran inside the cancelling transaction');
  assert.equal(f.processing.getTask(task.id).status, 'draft');
});

test('after a cancelled unit the source takes new work normally (positive control)', t => {
  const f = fixture(t), source = f.source('Cancelled, then used'), move = f.storage.moveExact;
  f.draftTask(source.id);
  f.storage.moveExact = () => { throw Object.assign(new Error('synthetic move failure'), { code: 'lifecycle_cross_device' }); };
  f.sweep(); f.storage.moveExact = move;
  assert.equal(f.audits('dataset.abandoned_new_task_trash_cancelled').length, 1);
  assert.ok(f.draftTask(source.id));
  assert.ok(f.submit(source.id).attempt);
});

test('a retry admitted while the sweep fails, then cancelled by the sweep, can never move the photos with its stale intent', t => {
  const f = fixture(t), source = f.source('Retry, cancel, stale executor'), task = f.draftTask(source.id);
  const move = f.storage.moveExact, locked = f.processing.locked;
  let retried = null;
  f.storage.moveExact = () => { throw Object.assign(new Error('synthetic conflict'), { code: 'lifecycle_conflict' }); };
  // Another process retries right after the sweep's failure commits: its intent commits and its executor holds that snapshot.
  f.processing.locked = function (fn) { const out = locked.call(this, fn); const failed = !retried && !this.database.isTransaction && this.database.prepare("SELECT id FROM storage_mutations WHERE status='failed'").get(); if (failed) retried = this.retryStorageMutation(failed.id, 'ops:api'); return out; };
  assert.deepEqual(f.sweep(), []);
  f.storage.moveExact = move; f.processing.locked = locked;
  assert.equal(retried?.status, 'intent', 'the retry was admitted');
  assert.equal(f.audits('dataset.abandoned_new_task_trash_cancelled').length, 1, 'the sweep catch reloaded that intent and cancelled the unit');
  assert.equal(f.processing.getTask(task.id).status, 'draft');
  // The admitted executor resumes with its old intent: refused before any file moves.
  assert.throws(() => applyStorageMutation(f.processing, f.storage, retried), { code: 'lifecycle_superseded' });
  assert.ok(fs.existsSync(f.photoPath(source)), 'photos still in place');
  assert.deepEqual(fs.readdirSync(f.config.trashMount), [], 'nothing moved into the trash');
  const after = f.processing.getStorageMutation(retried.id);
  assert.equal(after.status, 'failed'); assert.equal(after.errorCode, 'abandoned_new_task_cancelled', 'the cancel stands');
  assert.deepEqual(reconcileStorageMutations(f.processing, f.storage), [], 'nothing left for the reconciler');
  assert.ok(f.draftTask(source.id), 'the source is usable again');
});

test('the same rule lets the current intent run: an ordinary retry after a failure moves and completes', t => {
  const f = fixture(t), source = f.source('Ordinary retry'), mutation = f.processing.beginTrashMutation(source.id, 'owner');
  const failed = f.processing.failStorageMutation(mutation.id, 'lifecycle_conflict', 'first try failed');
  const retried = f.processing.retryStorageMutation(mutation.id, 'ops:api');
  assert.ok(retried.updatedAt > failed.updatedAt && failed.updatedAt >= mutation.updatedAt, 'each admitted intent is a strictly newer version');
  assert.equal(applyStorageMutation(f.processing, f.storage, retried).status, 'complete');
  const moved = fs.readdirSync(f.config.trashMount);
  f.storage.moveExact = () => assert.fail('a stale intent never moves files');
  assert.equal(applyStorageMutation(f.processing, f.storage, mutation).status, 'complete', 'the first intent snapshot cannot run again; it reports the journal\'s completion');
  assert.deepEqual(fs.readdirSync(f.config.trashMount), moved);
});

test('journal tokens never repeat: fail and retry at one frozen clock value still give each admission its own token', t => {
  const f = fixture(t), source = f.source('Frozen clock'), first = f.processing.beginTrashMutation(source.id, 'owner');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(first.updatedAt) });
  const tokens = [first.updatedAt];
  f.processing.failStorageMutation(first.id, 'lifecycle_conflict', 'fail 1'); tokens.push(f.processing.getStorageMutation(first.id).updatedAt);
  const a = f.processing.retryStorageMutation(first.id, 'ops:a'); tokens.push(a.updatedAt);
  f.processing.failStorageMutation(first.id, 'lifecycle_conflict', 'fail 2'); tokens.push(f.processing.getStorageMutation(first.id).updatedAt);
  const b = f.processing.retryStorageMutation(first.id, 'ops:b'); tokens.push(b.updatedAt);
  assert.deepEqual([...tokens].sort(), tokens, 'strictly increasing'); assert.equal(new Set(tokens).size, tokens.length, 'no token repeats');
  t.mock.timers.reset();
  assert.throws(() => applyStorageMutation(f.processing, f.storage, a), { code: 'lifecycle_superseded' }, 'A cannot run as B');
  assert.equal(applyStorageMutation(f.processing, f.storage, b).status, 'complete');
});

test('an older executor cannot fail a newer retry: its late failure lands nowhere and the retry still completes', t => {
  const f = fixture(t), source = f.source('Late failure'), a = f.processing.beginTrashMutation(source.id, 'owner'), locked = f.processing.locked, move = f.storage.moveExact;
  let b = null, conflicted = false;
  f.storage.moveExact = () => { conflicted = true; throw Object.assign(new Error('synthetic conflict'), { code: 'lifecycle_conflict' }); };
  // After A's conflict and before A's failure lock, a peer recorded a failure and an operator retry B was admitted.
  f.processing.locked = function (fn) { if (conflicted && !b && !this.database.isTransaction) { conflicted = false; this.failStorageMutation(a.id, 'lifecycle_conflict', 'peer failure'); b = this.retryStorageMutation(a.id, 'ops:b'); } return locked.call(this, fn); };
  assert.throws(() => applyStorageMutation(f.processing, f.storage, a), { code: 'lifecycle_superseded' }, 'A reports lost ownership, not its own failure');
  f.processing.locked = locked; f.storage.moveExact = move;
  const now = f.processing.getStorageMutation(a.id);
  assert.equal(now.status, 'intent'); assert.equal(now.updatedAt, b.updatedAt, 'B is untouched by A\'s late failure');
  assert.equal(applyStorageMutation(f.processing, f.storage, b).status, 'complete');
});

test('an older executor cannot advance a newer retry: its late applied write is refused and the retry finishes truthfully', t => {
  const f = fixture(t), source = f.source('Late applied'), a = f.processing.beginTrashMutation(source.id, 'owner'), mark = f.processing.markStorageMutationFsApplied;
  let b = null;
  // A renamed the photos; before it records that, a peer failed the entry and retry B was admitted.
  f.processing.markStorageMutationFsApplied = (id, options) => { if (!b) { f.processing.failStorageMutation(id, 'lifecycle_conflict', 'peer failure'); b = f.processing.retryStorageMutation(id, 'ops:b'); } return mark.call(f.processing, id, options); };
  assert.throws(() => applyStorageMutation(f.processing, f.storage, a), { code: 'lifecycle_superseded' });
  f.processing.markStorageMutationFsApplied = mark;
  const now = f.processing.getStorageMutation(a.id);
  assert.equal(now.status, 'intent'); assert.equal(now.updatedAt, b.updatedAt, 'A did not publish into B, and did not mark it failed');
  assert.equal(applyStorageMutation(f.processing, f.storage, b).status, 'complete', 'B finds the photos already moved and completes');
  assert.equal(f.processing.getDataset(source.id).status, 'trashed');
});

test('a lost completion is not success: with a newer retry still open, the executor and its restore caller both report failure', t => {
  const f = fixture(t), copied = f.source('Lost completion'), task = f.draftTask(copied.id);
  assert.deepEqual(f.sweep(), [copied.id]);
  const container = f.processing.activeTrashForEntity('task', task.id), complete = f.processing.completeStorageMutation;
  let b = null;
  // A moved the photos back and holds its applied token; before its completion, a peer failed the journal and retry B was admitted.
  f.processing.completeStorageMutation = (id, options) => { if (!b) { f.processing.failStorageMutation(id, 'lifecycle_conflict', 'peer failure'); b = f.processing.retryStorageMutation(id, 'ops:b'); } return complete.call(f.processing, id, options); };
  assert.equal(restoreContainerTrash(f.processing, f.storage, container.id, 'ops:staff'), null, 'the restore is not reported as done');
  f.processing.completeStorageMutation = complete;
  const now = f.processing.getStorageMutation(b.id);
  assert.equal(now.status, 'intent'); assert.equal(now.updatedAt, b.updatedAt, 'B is still open and untouched');
  assert.throws(() => applyStorageMutation(f.processing, f.storage, { ...b, status: 'fs_applied', updatedAt: 'stale-applied-token' }), { code: 'lifecycle_superseded' }, 'the executor itself: lost ownership throws');
  assert.equal(applyStorageMutation(f.processing, f.storage, b).status, 'complete', 'B finishes truthfully');
});

test('a peer\'s completion stands even if a later restore changed the paths before this executor checked them', t => {
  const f = fixture(t), source = f.source('Peer complete'), first = f.processing.beginTrashMutation(source.id, 'owner');
  assert.throws(() => applyStorageMutation(f.processing, f.storage, first, { faultAt: 'after_fs' }), { code: 'fault_injected' });
  const a = f.processing.getStorageMutation(first.id), read = f.processing.getStorageMutation;
  assert.equal(a.status, 'fs_applied');
  let once = true;
  // A read its applied row; then peer B completed the same journal and an ordinary restore moved the photos back.
  f.processing.getStorageMutation = function (id) {
    if (once && id === a.id) { once = false; f.processing.getStorageMutation = read; const snapshot = read.call(f.processing, id);
      assert.equal(applyStorageMutation(f.processing, f.storage, snapshot).status, 'complete', 'B completes');
      const restore = f.processing.beginRestoreMutation(snapshot.trashId, 'ops:staff'); assert.equal(applyStorageMutation(f.processing, f.storage, restore).status, 'complete');
      return snapshot; }
    return read.call(f.processing, id);
  };
  const outcome = applyStorageMutation(f.processing, f.storage, a);
  assert.equal(outcome.status, 'complete', 'A reports the journal as complete, not failed');
  const journal = f.processing.getStorageMutation(a.id);
  assert.equal(journal.status, 'complete'); assert.equal(journal.errorCode ?? null, null, 'no failure recorded');
  assert.equal(f.processing.getDataset(source.id).status, 'finalized', 'the later restore stands');
  // Control: a genuine conflict on A's own current journal is still failed and thrown.
  const other = f.source('Genuine conflict'), own = f.processing.beginTrashMutation(other.id, 'owner');
  fs.mkdirSync(path.join(f.config.trashMount, own.destinationRelativePath), { recursive: true });
  assert.throws(() => applyStorageMutation(f.processing, f.storage, own), { code: 'lifecycle_conflict' });
  assert.equal(f.processing.getStorageMutation(own.id).status, 'failed');
});

test('the failure decision reads the durable row: a peer that completed the journal before A\'s failure lock is reported, not failed', t => {
  const f = fixture(t), source = f.source('Gap complete'), first = f.processing.beginTrashMutation(source.id, 'owner');
  assert.throws(() => applyStorageMutation(f.processing, f.storage, first, { faultAt: 'after_fs' }), { code: 'fault_injected' });
  const a = f.processing.getStorageMutation(first.id), locked = f.processing.locked;
  fs.mkdirSync(path.dirname(f.photoPath(source)), { recursive: true }); fs.writeFileSync(f.photoPath(source), 'photo'); // A's check will find the source again
  let peer = false;
  f.processing.locked = function (fn) { if (!peer && !this.database.isTransaction) { peer = true; assert.equal(this.completeStorageMutation(a.id, { token: a.updatedAt }).status, 'complete', 'peer B completes'); } return locked.call(this, fn); };
  const outcome = applyStorageMutation(f.processing, f.storage, a);
  f.processing.locked = locked;
  assert.equal(outcome.status, 'complete', 'completed by a peer, not a conflict');
  const journal = f.processing.getStorageMutation(a.id);
  assert.equal(journal.status, 'complete'); assert.equal(journal.errorCode ?? null, null);
});

test('an early stale-intent refusal reports a journal a peer already completed; a still-open newer one stays lost ownership', t => {
  const f = fixture(t), source = f.source('Early complete'), a = f.processing.beginTrashMutation(source.id, 'owner');
  assert.equal(applyStorageMutation(f.processing, f.storage, { ...a }).status, 'complete', 'peer completes the same journal');
  const moved = fs.readdirSync(f.config.trashMount); f.storage.moveExact = () => assert.fail('no stale filesystem effect');
  assert.equal(applyStorageMutation(f.processing, f.storage, { ...a, status: 'intent', updatedAt: 'stale-token' }).status, 'complete');
  assert.deepEqual(fs.readdirSync(f.config.trashMount), moved);
  const other = f.source('Early open'), c = f.processing.beginTrashMutation(other.id, 'owner');
  f.processing.failStorageMutation(c.id, 'lifecycle_conflict', 'peer'); f.processing.retryStorageMutation(c.id, 'ops:b');
  assert.throws(() => applyStorageMutation(f.processing, f.storage, c), { code: 'lifecycle_superseded' }, 'newer and still open: never success');
});

test('readiness ignores journals the sweep cancelled but still lists them; a genuine failed journal still blocks', t => {
  const f = fixture(t), blocked = () => f.processing.storageMutationSummary().some(row => row.status === 'failed' && Number(row.count) - Number(row.cancelled || 0) > 0);
  // Cancelled at intent: the sweep's move fails and the unit is cancelled.
  const intent = f.source('Cancelled intent'); f.draftTask(intent.id);
  const move = f.storage.moveExact; f.storage.moveExact = () => { throw Object.assign(new Error('simulated I/O error'), { code: 'EIO' }); };
  assert.deepEqual(f.sweep(), []); f.storage.moveExact = move;
  // Cancelled after a deterministic conflict, keeping that conflict's error code.
  const conflict = f.source('Cancelled conflict'); f.draftTask(conflict.id);
  f.storage.moveExact = () => { throw Object.assign(new Error('synthetic conflict'), { code: 'lifecycle_conflict' }); };
  assert.deepEqual(f.sweep(), []); f.storage.moveExact = move;
  const failed = f.processing.storageMutationSummary().find(row => row.status === 'failed');
  assert.equal(failed.count, 2, 'both stay visible as failed history'); assert.equal(failed.cancelled, 2);
  assert.equal(blocked(), false, 'cancelled sweep journals do not block');
  const genuine = f.source('Genuine'), m = f.processing.beginTrashMutation(genuine.id, 'owner');
  f.processing.failStorageMutation(m.id, 'lifecycle_conflict', 'real failure');
  assert.equal(blocked(), true, 'a genuine failure still blocks');
});
