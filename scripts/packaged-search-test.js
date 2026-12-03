const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const resources = path.resolve(path.dirname(process.execPath), '../Resources');
const executed = [];
const spawn = childProcess.spawn;
childProcess.spawn = function (file, ...args) {
  const child = spawn(file, ...args);
  child.once('spawn', () => executed.push(file));
  return child;
};
const { searchArchive } = require(path.join(resources, 'app.asar/lib/search.js'));

async function check() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hindcast-packaged-search-'));
  try {
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const query = 'search fixture';
    const record = { type: 'user', message: { content: query } };
    fs.writeFileSync(path.join(root, id + '.jsonl'), JSON.stringify(record) + '\n');
    const sessions = new Map([[id, { id, agent: 'claude', title: 'Notebook' }]]);
    const reply = await searchArchive(query, sessions, 50, { roots: [root] });
    assert.equal(reply.contentSearchAvailable, true);
    assert.equal(reply.results[0]?.snippets[0]?.snippet, query);
    assert.equal(executed.length, 1);
    assert.equal(path.basename(executed[0]), 'rg');
    assert.ok(executed[0].startsWith(path.join(resources, 'app.asar.unpacked') + path.sep), executed[0]);
    console.log('Packaged full-text search used the bundled ripgrep.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

check().catch((err) => { console.error(err); process.exitCode = 1; });
