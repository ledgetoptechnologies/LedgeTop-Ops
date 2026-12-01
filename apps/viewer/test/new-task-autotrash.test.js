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
const { trashAbandonedNewTaskDatasets, restoreContainerTrash } = require('../server/containerLifecycle');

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
  // A finalized managed source with one photo, as a New task server import leaves it.
  const source = (displayName, input = {}) => {
    const dataset = processing.createDataset({ projectId: project.id, displayName, sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets', status: 'finalizing', ...input });
    if (dataset.storageMode === 'managed') { const file = path.join(config.datasetsMount, dataset.relativePath, 'a.jpg'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'photo'); }
    return processing.finalizeDataset(dataset.id, [{ relativePath: 'a.jpg', byteSize: 5, sha256: sha256('photo') }], sha256(displayName));
  };
  const draftTask = (datasetId, hours = 25) => { const task = processing.createTask({ projectId: project.id, datasetId, displayName: `Task ${crypto.randomUUID().slice(0, 6)}` }); ageTask(task.id, hours); return task; };
  const submit = datasetId => processing.createTaskSubmission({ subject: 'ops:test', submissionId: crypto.randomUUID(), requestHash: crypto.randomBytes(32).toString('hex'), projectId: project.id, datasetId, taskDisplayName: 'Started task', providerId: provider.id, options: { dsm: true }, capabilityFingerprint: 'fp' });
  const sweep = () => trashAbandonedNewTaskDatasets(processing, storage, { actor: 'test-maintenance' });
  return { database, processing, storage, project, age, ageTask, source, draftTask, submit, sweep };
}

test('only the server sets or keeps the New task marker; dataset metadata cannot set or clear it', t => {
  const f = fixture(t);
  const forged = f.processing.createDataset({ projectId: f.project.id, displayName: 'Forged', sourceType: 'upload', storageMode: 'managed', rootKey: 'datasets', metadata: { createdByNewTask: true, note: 'kept' } });
  assert.deepEqual(f.processing.getDataset(forged.id).metadata, { note: 'kept' }, 'metadata cannot carry the marker');
  const marked = f.processing.createDataset({ projectId: f.project.id, displayName: 'Marked', sourceType: 'upload', storageMode: 'managed', rootKey: 'datasets', createdByNewTask: true });
  assert.equal(f.processing.getDataset(marked.id).metadata.createdByNewTask, true);
  f.processing.updateDatasetMetadata(forged.id, { metadata: { createdByNewTask: true } });
  assert.equal(f.processing.getDataset(forged.id).metadata.createdByNewTask, undefined, 'a PATCH cannot set it');
  f.processing.updateDatasetMetadata(marked.id, { metadata: { other: 1 } });
  assert.deepEqual(f.processing.getDataset(marked.id).metadata, { other: 1, createdByNewTask: true }, 'a PATCH cannot clear it');
});

test('a New task source unused for a day goes to the Recycle Bin with its never-started draft task', t => {
  const f = fixture(t);
  const copied = f.source('Copied source', { createdByNewTask: true }); f.age(copied.id, 25);
  const task = f.draftTask(copied.id);
  const upload = f.processing.createDataset({ projectId: f.project.id, displayName: 'New task upload', sourceType: 'upload', storageMode: 'managed', rootKey: 'datasets', createdByNewTask: true }); f.age(upload.id, 25);
  assert.deepEqual(f.sweep().sort(), [copied.id, upload.id].sort());
  assert.equal(f.processing.getDataset(copied.id).status, 'trashed');
  assert.ok(f.processing.activeTrashForEntity('task', task.id), 'the draft task is in the Recycle Bin');
  assert.equal(f.processing.getDataset(upload.id).status, 'trashed');
  const audits = f.database.prepare("SELECT entity_id FROM audit_events WHERE action='dataset.abandoned_new_task_trashed'").all().map(row => row.entity_id).sort();
  assert.deepEqual(audits, [copied.id, upload.id].sort());
  assert.deepEqual(f.sweep(), [], 'a second pass finds nothing');
});

test('ordinary adoptions, external references and uploads outside New task are never auto-trashed', t => {
  const f = fixture(t);
  // Hermes's probe: an ordinary server import referencing its source in place, empty metadata, no New task operation.
  const external = f.source('Adopted external', { metadata: {}, storageMode: 'external_reference', rootKey: 'dataset_import' }); f.age(external.id, 48);
  const adopted = f.source('Adopted managed', { metadata: { rawPhotoCopy: true } }); f.age(adopted.id, 48);
  const library = f.processing.createDataset({ projectId: f.project.id, displayName: 'Library upload', sourceType: 'upload', storageMode: 'managed', rootKey: 'datasets', metadata: { newTask: true } }); f.age(library.id, 48);
  assert.deepEqual(f.sweep(), []);
  for (const dataset of [external, adopted]) assert.equal(f.processing.getDataset(dataset.id).status, 'finalized');
  assert.equal(f.processing.getDataset(library.id).status, 'draft');
});

test('recent, started, edited or shared New task sources stay', t => {
  const f = fixture(t);
  const recent = f.source('Recent', { createdByNewTask: true }); f.age(recent.id, 2);
  const started = f.source('Started', { createdByNewTask: true }); f.age(started.id, 25); f.submit(started.id);
  const touched = f.source('Draft edited today', { createdByNewTask: true }); f.age(touched.id, 25); f.draftTask(touched.id, 1);
  const shared = f.source('Two tasks', { createdByNewTask: true }); f.age(shared.id, 25); f.draftTask(shared.id); f.draftTask(shared.id);
  assert.deepEqual(f.sweep(), []);
  for (const dataset of [recent, started, touched, shared]) assert.equal(f.processing.getDataset(dataset.id).status, 'finalized');
});

test('eligibility is rechecked when the trash is committed: work started after the selection keeps the source', t => {
  const f = fixture(t);
  const lone = f.source('Lone', { createdByNewTask: true }); f.age(lone.id, 25);
  const withTask = f.source('With task', { createdByNewTask: true }); f.age(withTask.id, 25); const task = f.draftTask(withTask.id);
  // The selection saw both as abandoned; before the trash commits, someone edits their draft tasks.
  const select = f.processing.abandonedNewTaskDatasets.bind(f.processing);
  f.processing.abandonedNewTaskDatasets = (...args) => {
    const ids = select(...args);
    f.draftTask(lone.id, 0);
    f.database.prepare('UPDATE processing_tasks SET updated_at=? WHERE id=?').run(new Date().toISOString(), task.id);
    return ids;
  };
  assert.deepEqual(f.sweep(), []);
  assert.equal(f.processing.getDataset(lone.id).status, 'finalized');
  assert.equal(f.processing.getDataset(withTask.id).status, 'finalized');
  assert.equal(f.processing.getTask(task.id).status, 'draft', 'no half-trashed task tree');
});

test('a source restored from the Recycle Bin is not auto-trashed again', t => {
  const f = fixture(t);
  const copied = f.source('Restored', { createdByNewTask: true }); f.age(copied.id, 25);
  const task = f.draftTask(copied.id);
  assert.deepEqual(f.sweep(), [copied.id]);
  const trash = f.processing.activeTrashForEntity('task', task.id);
  assert.ok(restoreContainerTrash(f.processing, f.storage, trash.id, 'ops:staff'), 'restored');
  assert.equal(f.processing.getDataset(copied.id).status, 'finalized');
  f.age(copied.id, 48); f.ageTask(task.id, 48);
  assert.deepEqual(f.sweep(), [], 'a restored source stays');
  assert.equal(f.processing.getDataset(copied.id).status, 'finalized');
});
