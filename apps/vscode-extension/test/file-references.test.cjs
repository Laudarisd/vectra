// Beginner guide: Checks that file and line mentions in an answer are found and turned into links.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { asksForLocation, findFileReferences, firstLineReference } = require('../build/navigation/fileReferences.js');

test('file mentions are found with their lines in every common spelling', () => {
  assert.deepEqual(findFileReferences('See src/app.py:12 and utils.ts:3-9.'), [
    { path: 'src/app.py', line: 12, endLine: undefined },
    { path: 'utils.ts', line: 3, endLine: 9 }
  ]);
  assert.deepEqual(findFileReferences('The bug is in simple_gnn.py (line 14).')[0], { path: 'simple_gnn.py', line: 14, endLine: undefined });
  assert.deepEqual(findFileReferences('Change model.py lines 20 to 25')[0], { path: 'model.py', line: 20, endLine: 25 });
  assert.deepEqual(findFileReferences('Open README.md first.')[0], { path: 'README.md', line: undefined, endLine: undefined });
  assert.deepEqual(findFileReferences('Visit example.com, e.g. for docs. Version 1.2.14 is out.'), [], 'web addresses and version numbers are not files');
});

test('the first place to jump to prefers a file with a line, then a bare line number', () => {
  assert.deepEqual(firstLineReference('Look at README.md, then fix app.py:7.'), { path: 'app.py', line: 7, endLine: undefined });
  assert.deepEqual(firstLineReference('Line 12 has the wrong import.'), { path: '', line: 12, endLine: undefined });
  assert.equal(firstLineReference('Everything looks fine.'), undefined);
});

test('only a question about where something is opens the editor by itself', () => {
  assert.equal(asksForLocation('which line has the issue?'), true);
  assert.equal(asksForLocation('where is the training loop defined?'), true);
  assert.equal(asksForLocation('show me the bug'), true);
  assert.equal(asksForLocation('add a preprocessing function'), false);
  assert.equal(asksForLocation('explain this file'), false);
});

test('the sidebar turns mentions into links and leaves other text alone', () => {
  const made = [];
  const element = () => { const node = { listeners: {}, setAttribute() {}, addEventListener(type, handler) { this.listeners[type] = handler; } }; made.push(node); return node; };
  const sandbox = { window: {}, document: { createTextNode: (text) => ({ text }), createElement: element }, String, RegExp, Number };
  new Function('window', 'document', fs.readFileSync('media/fileLinks.js', 'utf8'))(sandbox.window, sandbox.document);
  const opened = [];
  const nodes = sandbox.window.VectraFileLinks.linkify('Fix app.py:12, then check line 30. Done.', (reference) => opened.push(reference));
  assert.deepEqual(nodes.map((node) => node.text ?? `[${node.textContent}]`), ['Fix ', '[app.py:12]', ', then check ', '[line 30]', '. Done.']);
  made.forEach((link) => link.listeners.click());
  assert.deepEqual(opened, [{ path: 'app.py', line: 12, endLine: undefined }, { path: '', line: 30, endLine: undefined }]);
});
