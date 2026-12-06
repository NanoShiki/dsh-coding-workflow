import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const REQUIREMENTS = '需求清单.md';
export const MACRO = '宏观设计方案.md';
export const TASKS = '任务管理.md';
export const SHARED = '技术文档.md';
export const INDEX = 'index.md';
export const DESIGN = 'design.md';
export const DECISIONS = '## 决策日志';
export const MAX_DOCUMENT_BYTES = 256 * 1024;

async function atomicWrite(path, text) {
  const pending = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(pending, text, { flag: 'wx', mode: 0o600 });
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

async function directory(path, create) {
  if (create) await mkdir(path).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  if (!(await lstat(path)).isDirectory()) throw new Error(`Workflow directory must be a real directory: ${path}`);
  return path;
}

async function documentPath(change, task, filename) {
  const root = await realpath(change.workspacePath);
  if (root !== change.workspacePath) throw new Error('The workspace directory moved.');
  let base = await directory(join(root, 'changes'), false);
  base = await directory(join(base, change.slug), false);
  if (task) {
    const tasks = await directory(join(base, 'tasks'), false);
    base = await directory(join(tasks, task.id), false);
  }
  return join(base, filename);
}

async function readText(path) {
  if (!(await lstat(path)).isFile()) throw new Error('Workflow document must be a regular file.');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_DOCUMENT_BYTES) throw new Error('Workflow document is unavailable or too large.');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

export async function initializeChange(change, request) {
  const root = await realpath(change.workspacePath);
  if (root !== change.workspacePath) throw new Error('The workspace directory moved.');
  const parent = await directory(join(root, 'changes'), true);
  const path = join(parent, change.slug);
  await mkdir(path);
  try {
    await mkdir(join(path, 'tasks'));
    await writeFile(join(path, REQUIREMENTS), `# 需求清单\n\n## 原始需求\n\n${request}\n\n## 整理结果\n`, { flag: 'wx' });
    await writeFile(join(path, MACRO), `# 宏观设计方案\n\n${DECISIONS}\n`, { flag: 'wx' });
    await writeFile(join(path, TASKS), '# 任务管理\n', { flag: 'wx' });
    await writeFile(join(path, SHARED), '# 共享技术文档\n', { flag: 'wx' });
  } catch (error) {
    await rm(path, { recursive: true, force: true });
    throw error;
  }
  // Rollback removes only the files this call just initialized.
  return () => rm(path, { recursive: true, force: true });
}

export async function initializeTask(change, task) {
  const base = await documentPath(change, null, 'tasks');
  await directory(base, false);
  const path = join(base, task.id);
  await mkdir(path);
  try {
    const criteria = task.criteria.map(item => `- [ ] ${item}`).join('\n');
    await writeFile(join(path, INDEX), `# ${task.title}\n\n## 任务描述\n\n${task.description}\n\n## 验收条件\n\n${criteria}\n\n${DECISIONS}\n`, { flag: 'wx' });
    await writeFile(join(path, DESIGN), '# 详细设计\n', { flag: 'wx' });
  } catch (error) {
    await rm(path, { recursive: true, force: true });
    throw error;
  }
  return () => rm(path, { recursive: true, force: true });
}

export async function readDocument(change, task, filename) {
  return readText(await documentPath(change, task, filename));
}

export async function editDocument(change, task, filename, transform) {
  const path = await documentPath(change, task, filename);
  const prior = await readText(path);
  const text = transform(prior);
  if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw new Error('Workflow document exceeds 256 KiB.');
  await atomicWrite(path, text);
  return () => atomicWrite(path, prior);
}

export class StateFile {
  constructor(directory) {
    this.directory = directory;
    this.path = join(directory, 'changes.json');
  }

  async load() {
    const raw = await readFile(this.path, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '{"version":1,"changes":[]}';
    });
    const state = JSON.parse(raw);
    if (state.version !== 1 || !Array.isArray(state.changes)) throw new Error('Unsupported workflow state.');
    return state.changes;
  }

  async commit(changes) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await atomicWrite(this.path, JSON.stringify({ version: 1, changes }, null, 2) + '\n');
  }
}
