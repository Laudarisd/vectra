// Beginner guide: Checks the changed-block diff behind the in-editor tick and cross review.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const { applyHunk, diffLines, revertHunk } = require('../build/review/lineDiff.js');

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'vscode') return { workspace: {}, window: {} };
  return originalLoad.call(this, request, parent, isMain);
};
const { EditProposalManager } = require('../build/workspace/EditProposalManager.js');
Module._load = originalLoad;

const before = ['one', 'two', 'three', 'four', 'five', 'six', ''].join('\n');
const after = ['one', 'TWO', 'three', 'four', 'inserted', 'five', ''].join('\n');

test('separate edits become separate blocks with the right line numbers', () => {
  assert.deepEqual(diffLines(before, after), [
    { oldStart: 1, oldLines: ['two'], newStart: 1, newLines: ['TWO'] },
    { oldStart: 4, oldLines: [], newStart: 4, newLines: ['inserted'] },
    { oldStart: 5, oldLines: ['six'], newStart: 6, newLines: [] }
  ]);
  assert.deepEqual(diffLines(before, before), []);
  assert.deepEqual(diffLines('', 'a\nb'), [{ oldStart: 0, oldLines: [''], newStart: 0, newLines: ['a', 'b'] }]);
});

test('accepting every block reaches the new text, rejecting every block returns the old', () => {
  let text = before;
  for (let hunks = diffLines(text, after); hunks.length; hunks = diffLines(text, after)) text = applyHunk(text, hunks[0]);
  assert.equal(text, after);
  let proposed = after;
  for (let hunks = diffLines(before, proposed); hunks.length; hunks = diffLines(before, proposed)) proposed = revertHunk(proposed, hunks[hunks.length - 1]);
  assert.equal(proposed, before);
  assert.equal(applyHunk('a\r\nb\r\n', diffLines('a\r\nb\r\n', 'a\r\nB\r\n')[0]), 'a\r\nB\r\n', 'line endings are kept');
});

test('one block can be accepted and another rejected within the same proposal', async () => {
  let disk = before;
  const patches = new EditProposalManager({ readWholeFile: async () => ({ exists: true, content: disk }) });
  patches.applyProposal = async (proposal) => { disk = proposal.proposedContent; };
  let changes = 0;
  patches.onDidChange(() => changes++);
  const proposal = await patches.proposeFile('src/a.ts', after);

  await patches.acceptHunk(proposal.id, 0);
  assert.equal(disk, ['one', 'TWO', 'three', 'four', 'five', 'six', ''].join('\n'), 'only the accepted block is written');
  assert.equal(proposal.status, 'pending');
  assert.equal(diffLines(proposal.baseContent, proposal.proposedContent).length, 2);

  patches.rejectHunk(proposal.id, 0);
  assert.deepEqual(diffLines(proposal.baseContent, proposal.proposedContent).map((hunk) => hunk.oldLines), [['six']]);

  await patches.acceptHunk(proposal.id, 0);
  assert.equal(disk, ['one', 'TWO', 'three', 'four', 'five', ''].join('\n'));
  assert.equal(proposal.status, 'accepted', 'the last block finishes the proposal');
  assert.ok(changes >= 4, 'every step tells the chat panel and the editor');
});
