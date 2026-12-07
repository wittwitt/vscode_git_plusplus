'use strict';

const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const {
  buildRefTree, readRefs, openHistory, readHistory, readCommitDiff, readCommitFiles, readCommitFileDiff,
  readCommitFileComparison, findHistoryMatch, resolveCommit, readBranchTipsContaining, readRemoteTagNames,
} = require('../src/git');
const { BranchFilter } = require('../src/branchFilter');
const { BranchColors } = require('../src/branchColors');
const { parseNativeGraph, createGraphPainter, nativeGraphGeometry, nextDiffSelection } = require('../media/graph');

test('streams commit pages past the command output buffer limit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'git-plus-plus-history-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const count = 6500;
  const subject = 'á'.repeat(1350);
  const commits = Array.from({ length: count }, (_, index) => {
    const message = `${index === 0 ? 'Oldest match ' : ''}${subject}`;
    return `commit refs/heads/main\ncommitter Tester <test@example.invalid> ${1700000000 + index} +0000\n` +
      `data ${Buffer.byteLength(message)}\n${message}\n\n`;
  }).join('');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: root, input: commits });
  const tip = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: root, encoding: 'utf8' }).trim();
  const history = openHistory(root, 'git', [tip]);
  try {
    const first = await history.read(200);
    assert.equal(first.commits.length, 200);
    assert.equal(first.hasMore, true);
    assert.equal(first.commits[0].subject, subject);
    const match = await findHistoryMatch(root, 'git', [tip], 'Oldest match');
    assert.equal(match.position, count);
    let previous = first.commits.at(-1);
    for (let offset = 200; offset < count; offset += 200) {
      const page = await history.read(offset + 200, offset);
      assert.equal(page.commits.length, Math.min(200, count - offset));
      assert.equal(previous.parents[0], page.commits[0].hash);
      assert.equal(page.hasMore, offset + 200 < count);
      previous = page.commits.at(-1);
    }
    assert.equal(previous.hash, match.hash);
    assert.equal(previous.subject, `Oldest match ${subject}`);
  } finally {
    history.close();
  }
});

test('streams Git’s native graph, including octopus connectors and filtered history', async t => {
  const root = mkdtempSync(join(tmpdir(), 'git-plus-plus-native-graph-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', ...args,
  ], { cwd: root, input: '', encoding: 'utf8' });
  git('init', '-q');
  const tree = git('mktree').trim();
  const commit = (subject, ...parents) =>
    git('commit-tree', tree, ...parents.flatMap(hash => ['-p', hash]), '-m', subject).trim();
  const base = commit('Base');
  const sides = Array.from({ length: 5 }, (_, index) => commit(`Side ${index}`, base));
  const merge = commit('Octopus', ...sides.slice(0, 4));
  const tip = commit('Merge the octopus', sides[4], merge);
  const modes = [
    [{}, []],
    [{ firstParent: true }, ['--first-parent']],
  ];
  for (const [options, flags] of modes) {
    const expected = git('log', '--graph', '--no-color', '--topo-order', '--format=%H', ...flags, tip, '--')
      .trimEnd().split('\n').map(line => line.replace(/[a-f0-9]{40,64}$/, '').trimEnd());
    const history = openHistory(root, 'git', [tip], options);
    try {
      const first = await history.read(1);
      const remaining = await history.read(20, 1);
      const commits = [...first.commits, ...remaining.commits];
      const actual = commits.flatMap(({ graph }) =>
        graph.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map(line => line.trimEnd()));
      assert.deepEqual(actual, expected);
      assert.deepEqual(commits[0].parents, [sides[4], merge]);
      if (!flags.length) {
        assert.match(commits[0].graph, /\x1b\[3[1-6]m/);
        assert.ok(commits.some(({ hash, graph }) => hash === merge && graph.includes('-')));
      }
    } finally {
      history.close();
    }
  }
});

test('joins native graph line segments at commit dots and across row boundaries', () => {
  const tip = parseNativeGraph('*\n\x1b[31m|\x1b[m\x1b[32m\\\x1b[m');
  const branch = parseNativeGraph('\x1b[31m|\x1b[m *\n\x1b[31m|\x1b[m\x1b[32m/\x1b[m');
  const parent = parseNativeGraph('*');
  const tipDrawing = nativeGraphGeometry(tip, undefined, branch[0], false, false);
  const branchDrawing = nativeGraphGeometry(branch, tip.at(-1), parent[0], true, true);
  const parentDrawing = nativeGraphGeometry(parent, branch.at(-1), undefined, true, false);
  assert.deepEqual(tipDrawing.dots, [{ x: 7.5, y: 6.5, color: 0 }]);
  assert.deepEqual(branchDrawing.dots, [{ x: 22.5, y: 6.5, color: 1 }]);
  assert.deepEqual(parentDrawing.dots, [{ x: 7.5, y: 6.5, color: 0 }]);
  assert.deepEqual(tipDrawing.paths.get(1), ['M7.5 13C7.5 17.333 22.5 21.667 22.5 26']);
  assert.deepEqual(branchDrawing.paths.get(1), ['M22.5 0V6.5', 'M22.5 6.5V13', 'M22.5 13C22.5 17.333 7.5 21.667 7.5 26']);
  assert.deepEqual(parentDrawing.paths.get(0), ['M7.5 0V6.5']);
  assert.equal(nativeGraphGeometry(parent, parent[0], undefined, false, false).paths.size, 0);
});

test('keeps the first-parent line color through native color changes and reconvergence', () => {
  const fixture = [
    { hash: 'merge', parents: ['main', 'side'], graph: '*\n\x1b[32m|\x1b[m\x1b[31m\\\x1b[m' },
    { hash: 'side', parents: ['base'], graph: '\x1b[35m|\x1b[m *\n\x1b[36m|\x1b[m\x1b[31m/\x1b[m' },
    { hash: 'main', parents: ['base'], graph: '*' },
    { hash: 'base', parents: [], graph: '*' },
  ];
  const rows = fixture.map(({ graph }) => parseNativeGraph(graph));
  const paint = createGraphPainter();
  const paints = fixture.map((commit, index) => paint(commit, rows[index]));
  assert.deepEqual(paints[0], [[0], [0, 1]]);
  assert.equal(paints[1][0][0], 0);
  assert.equal(paints[1][0][2], 1);
  assert.deepEqual(paints[1][1], [0, 1]);
  assert.equal(paints[2][0][0], 0);
  assert.equal(paints[3][0][0], 0);

  const drawing = nativeGraphGeometry(rows[2], rows[1].at(-1), rows[3][0], false, true, undefined, {
    rows: paints[2], previous: paints[1].at(-1), next: paints[3][0],
  });
  assert.deepEqual(drawing.paths.get(0), ['M7.5 0V6.5', 'M7.5 6.5V13']);
  assert.equal(drawing.dots[0].color, 0);
});

test('keeps a non-merge commit the same color when the next row belongs to another branch', () => {
  const red = glyph => `\x1b[31m${glyph}\x1b[m`;
  const green = glyph => `\x1b[32m${glyph}\x1b[m`;
  const commits = [
    { hash: 'merge', parents: ['main', 'side'], graph: `*\n${red('|')}${green('\\')}` },
    { hash: 'side', parents: ['older-side'], graph: `${red('|')} *` },
    { hash: 'main', parents: ['older-main'], graph: `* ${green('|')}` },
  ];
  const rows = commits.map(({ graph }) => parseNativeGraph(graph));
  const paint = createGraphPainter();
  const paints = commits.map((commit, index) => paint(commit, rows[index]));
  const drawing = nativeGraphGeometry(rows[1], rows[0].at(-1), rows[2][0], true, false, undefined, {
    rows: paints[1], previous: paints[0].at(-1), next: paints[2][0],
  });
  assert.equal(paints[2][0][2], paints[1][0][2]);
  assert.equal(drawing.dots[0].color, 1);
  assert.deepEqual(drawing.paths.get(1), ['M22.5 0V6.5', 'M22.5 6.5V13']);
});

test('starts a commit-row slash where the preceding collapse ended', () => {
  const blue = glyph => `\x1b[1;32m${glyph}\x1b[m`;
  const left = glyph => `\x1b[1;35m${glyph}\x1b[m`;
  const child = parseNativeGraph(`${left('|')} ${blue('|')} * ${blue('/')}\n${left('|')} ${blue('|')}${blue('/')} ${blue('/')}`);
  const parent = parseNativeGraph(`${left('|')} * ${blue('/')}\n${left('|')}${left('/')} ${blue('/')}`);
  const childDrawing = nativeGraphGeometry(child, undefined, parent[0], false, true);
  const parentDrawing = nativeGraphGeometry(parent, child.at(-1), undefined, true, false);
  assert.ok(childDrawing.paths.get(7).some(path => path.endsWith('37.5 26')));
  assert.ok(parentDrawing.paths.get(7).some(path => path.startsWith('M37.5 0')));
  assert.ok(parentDrawing.paths.get(7).every(path => !path.startsWith('M45 0')));
});

test('draws Git’s long crossings and single-column shifts as continuous curves', () => {
  const boldCyan = glyph => `\x1b[1;36m${glyph}\x1b[m`;
  const graph = parseNativeGraph([
    `| |${boldCyan('_')}|${boldCyan('_')}|${boldCyan('/')}`,
    `|${boldCyan('/')}| | | |`,
  ].join('\n'));
  const { paths } = nativeGraphGeometry(graph);
  assert.deepEqual(paths.get(11), [
    'M67.5 0C67.5 4.333 30 8.667 22.5 13C15 17.333 7.5 21.667 7.5 26',
  ]);
  const shifted = nativeGraphGeometry(parseNativeGraph('  /\n /'));
  assert.deepEqual(shifted.paths.get(-1), ['M30 0C30 8.667 7.5 17.333 7.5 26']);
});

test('matches the slope of a shifted lane across commit rows of different heights', () => {
  const green = glyph => `\x1b[32m${glyph}\x1b[m`;
  const previous = parseNativeGraph(`*\n|${green('\\')}`);
  const merge = parseNativeGraph(`* ${green('\\')}\n|\\ ${green('\\')}`);
  const following = parseNativeGraph(`| | ${green('|')} *`);
  const previousScale = 58 / 26;
  const mergeScale = 34 / 26;
  const previousDrawing = nativeGraphGeometry(previous, undefined, merge[0], false, false, [1, previousScale, mergeScale]);
  const mergeDrawing = nativeGraphGeometry(merge, previous.at(-1), following[0], true, false, [previousScale, mergeScale, 1]);
  const followingDrawing = nativeGraphGeometry(following, merge.at(-1));
  const coords = path => path.match(/[\d.]+/g).map(Number);
  const [, , , , beforeX, beforeY, endX, endY] = coords(previousDrawing.paths.get(1)[0]);
  const [startX, startY, afterX, afterY, , , , , , , , , lastX, lastY] = coords(mergeDrawing.paths.get(1)[0]);
  assert.deepEqual([endX, startX, lastX, lastY], [22.5, 22.5, 37.5, 26]);
  const exitSlope = (endX - beforeX) / ((endY - beforeY) * previousScale);
  const entrySlope = (afterX - startX) / ((afterY - startY) * mergeScale);
  assert.ok(exitSlope > 0);
  assert.ok(Math.abs(exitSlope - entrySlope) < 0.000001);
  assert.deepEqual(followingDrawing.paths.get(1), ['M37.5 0V13']);

  const collapsing = parseNativeGraph(`| ${green('/')} *`);
  assert.deepEqual(nativeGraphGeometry(collapsing).paths.get(1), [
    'M30 0C30 4.333 22.5 8.667 22.5 13',
  ]);
});

test('reads tag refs across remotes without mistaking an unreachable remote for an empty one', async t => {
  const root = mkdtempSync(join(tmpdir(), 'git-plus-plus-tags-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  function git(...args) {
    execFileSync('git', [
      '-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', ...args,
    ], { cwd: root });
  }

  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'Initial commit');
  git('tag', 'release/lightweight');
  git('tag', '-a', 'release/annotated', '-m', 'Annotated tag');
  git('tag', 'local');
  for (const [remote, tag] of [['origin', 'release/lightweight'], ['archive', 'release/annotated']]) {
    const path = join(root, `${remote}.git`);
    git('init', '-q', '--bare', path);
    git('remote', 'add', remote, path);
    git('push', '-q', remote, `refs/tags/${tag}`);
  }
  assert.deepEqual(await readRemoteTagNames(root, 'git', []), new Set());
  assert.deepEqual(await readRemoteTagNames(root, 'git', ['origin', 'archive']), new Set([
    'refs/tags/release/lightweight', 'refs/tags/release/annotated',
  ]));
  git('remote', 'add', 'unreachable', join(root, 'missing.git'));
  assert.equal(await readRemoteTagNames(root, 'git', ['origin', 'unreachable']), undefined);
});

test('reads an empty repository and a merged history with branches and tags', async t => {
  const root = mkdtempSync(join(tmpdir(), 'git-plus-plus-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  function git(...args) {
    return execFileSync('git', [
      '-c', 'user.name=Git Plus Plus', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', ...args,
    ], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }
  function commit(subject, ...options) {
    git('commit', '--allow-empty', '-qm', subject, ...options);
    return git('rev-parse', 'HEAD');
  }

  git('init', '-q', '-b', 'main');
  assert.deepEqual(await readRefs(root, 'git'), []);
  assert.deepEqual(await readHistory(root, 'git', 10), { commits: [], hasMore: false });

  const first = commit('Initial commit', '--date=2001-01-01T01:00:00+08:00');
  git('checkout', '-qb', 'feature/ui');
  writeFileSync(join(root, 'interface.txt'), 'New interface\n');
  git('add', 'interface.txt');
  const feature = commit('Build the interface', '-m', 'Searchable body [literal]');
  git('tag', 'release/v1.0', first);
  git('-c', 'user.name=Release Bot', 'tag', '-a', 'release/v2.0', '-m', 'Version 2');
  git('checkout', '-q', 'main');
  const main = commit('main');
  const mergeSubject = 'Merge the UI branch \u{1F680}';
  git('merge', '-q', '--no-ff', 'feature/ui', '-m', mergeSubject);
  const merge = git('rev-parse', 'HEAD');
  assert.match(await readCommitDiff(root, 'git', merge, main), /\+New interface/);
  assert.equal(await readCommitDiff(root, 'git', merge, feature), '');
  git('update-ref', 'refs/remotes/origin/main', merge);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('tag', 'tree-only', 'HEAD^{tree}');

  const refs = await readRefs(root, 'git');
  assert.equal(refs.find(ref => ref.current).name, 'main');
  assert.equal(refs.find(ref => ref.group === 'remotes').name, 'origin/main');
  assert.equal(refs.some(ref => ref.name === 'origin/HEAD'), false);
  const tags = buildRefTree(refs.filter(ref => ref.group === 'tags'));
  assert.deepEqual(tags.map(({ label }) => label), ['tree-only', 'release']);
  const releaseTags = tags[1].children;
  assert.deepEqual(releaseTags.map(({ ref }) => [ref.name, ref.author, ref.hash]), [
    ['release/v1.0', 'Git Plus Plus', first],
    ['release/v2.0', 'Release Bot', feature],
  ]);
  const [lightweight, annotated] = releaseTags;
  assert.equal(lightweight.ref.tagger, undefined);
  assert.equal(annotated.ref.tagger, 'Release Bot');
  assert.equal(lightweight.ref.taggerDate, undefined);
  assert.equal(annotated.ref.taggerDate, git('for-each-ref', '--format=%(taggerdate:iso-strict)', annotated.ref.fullName));
  assert.equal(await resolveCommit(root, 'git', 'refs/tags/release/v2.0'), feature);
  await assert.rejects(resolveCommit(root, 'git', 'refs/tags/tree-only'));

  const short = await readHistory(root, 'git', 2);
  assert.equal(short.hasMore, true);
  assert.equal(short.commits.length, 2);
  assert.equal(short.commits[0].subject, mergeSubject);
  assert.deepEqual(short.commits[0].parents, [main, feature]);
  assert.equal(short.commits.some(commit => commit.hash === first), false);
  const fullOrder = await readHistory(root, 'git', 10, [merge]);
  const position = fullOrder.commits.findIndex(commit => commit.hash === feature) + 1;
  assert.deepEqual(await findHistoryMatch(root, 'git', [merge], 'BODY [LITERAL]'), { hash: feature, position });
  assert.deepEqual(await findHistoryMatch(root, 'git', [merge], feature.slice(0, 12).toUpperCase()), { hash: feature, position });
  assert.equal(await findHistoryMatch(root, 'git', [main], 'Searchable body'), undefined);
  assert.equal(await findHistoryMatch(root, 'git', [], 'Initial commit'), undefined);
  const firstParent = { firstParent: true };
  const linear = await readHistory(root, 'git', 10, [merge], firstParent);
  assert.deepEqual(linear.commits.map(commit => commit.hash), [merge, main, first]);
  assert.deepEqual(linear.commits[0].parents, [main, feature]);
  assert.equal(await findHistoryMatch(root, 'git', [merge], 'Searchable body', firstParent), undefined);
  assert.deepEqual(await findHistoryMatch(root, 'git', [merge], 'Initial commit', firstParent), { hash: first, position: 3 });
  const multiTip = await readHistory(root, 'git', 10, [merge, feature], firstParent);
  assert.ok(multiTip.commits.some(commit => commit.hash === feature));
  const scoped = await readHistory(root, 'git', 2, first);
  assert.deepEqual(scoped.commits.map(commit => commit.hash), [first]);
  assert.equal(scoped.commits[0].shortHash, git('show', '-s', '--abbrev=8', '--format=%h', first));
  assert.equal(scoped.commits[0].date, git('show', '-s', '--format=%cI', first));
  assert.notEqual(scoped.commits[0].date, git('show', '-s', '--format=%aI', first));
  assert.equal(scoped.hasMore, false);

  git('checkout', '-q', '--detach', first);
  const detached = commit('detached');
  const full = await readHistory(root, 'git', 10);
  assert.equal(full.hasMore, false);
  assert.equal(full.commits.some(commit => commit.hash === detached), true);
  assert.equal(full.commits.at(-1).hash, first);

  git('update-ref', 'refs/remotes/origin/topic', detached);
  assert.deepEqual(await readHistory(root, 'git', 10, []), { commits: [], hasMore: false });
  const filtered = await readHistory(root, 'git', 10, [feature, detached]);
  assert.deepEqual(new Set(filtered.commits.map(commit => commit.hash)), new Set([feature, detached, first]));
  assert.equal(filtered.commits.filter(commit => commit.hash === first).length, 1);
  assert.deepEqual(await readBranchTipsContaining(root, 'git', detached), new Set([detached]));
  assert.equal((await readBranchTipsContaining(root, 'git', first)).has(merge), true);

  git('remote', 'add', 'origin', join(root, 'unused-remote.git'));
  git('update-ref', 'refs/remotes/origin/main', main);
  git('update-ref', 'refs/remotes/origin/feature', feature);
  git('branch', '--set-upstream-to=origin/main', 'main');
  git('branch', '--set-upstream-to=origin/feature', 'feature/ui');
  git('branch', 'local-tracking', first);
  git('branch', '--set-upstream-to=main', 'local-tracking');
  git('switch', 'main');
  const tracking = await readRefs(root, 'git');
  const current = tracking.find(ref => ref.current);
  assert.equal(current.upstream, 'refs/remotes/origin/main');
  assert.deepEqual([current.ahead, current.behind], [2, 0]);
  const synced = tracking.find(ref => ref.fullName === 'refs/heads/feature/ui');
  assert.deepEqual([synced.ahead, synced.behind], [0, 0]);
  const localTracking = tracking.find(ref => ref.fullName === 'refs/heads/local-tracking');
  assert.deepEqual([localTracking.ahead, localTracking.behind], [undefined, undefined]);

  git('update-ref', 'refs/remotes/origin/main', detached);
  git('update-ref', 'refs/remotes/origin/feature', merge);
  const diverged = await readRefs(root, 'git');
  const [mainBranch, featureBranch] = [
    diverged.find(ref => ref.current),
    diverged.find(ref => ref.fullName === 'refs/heads/feature/ui'),
  ];
  assert.deepEqual([mainBranch.ahead, mainBranch.behind], [3, 1]);
  assert.deepEqual([featureBranch.ahead, featureBranch.behind], [0, 2]);

  git('update-ref', '-d', 'refs/remotes/origin/main');
  const gone = (await readRefs(root, 'git')).find(ref => ref.current);
  assert.deepEqual([gone.ahead, gone.behind], [undefined, undefined]);

  mkdirSync(join(root, 'nested'));
  const renamedPath = 'nested/ui [draft].txt';
  const addedPath = 'nested/notes [draft].txt';
  git('mv', 'interface.txt', renamedPath);
  writeFileSync(join(root, addedPath), 'Unrelated addition\n');
  git('add', '--', addedPath);
  const renamedCommit = commit('Rename interface');
  const changed = await readCommitFiles(root, 'git', renamedCommit, merge);
  const renamedFile = changed.find(file => file.path === renamedPath);
  const addedFile = changed.find(file => file.path === addedPath);
  assert.deepEqual(renamedFile, { status: 'R', path: renamedPath, oldPath: 'interface.txt' });
  assert.deepEqual(addedFile, { status: 'A', path: addedPath });
  const renamePatch = await readCommitFileDiff(root, 'git', renamedCommit, merge, renamedFile);
  assert.match(renamePatch, /rename from interface\.txt/);
  assert.doesNotMatch(renamePatch, /Unrelated addition/);
  assert.deepEqual(await readCommitFileComparison(root, 'git', renamedCommit, merge, renamedFile), {
    before: 'New interface\n', after: 'New interface\n',
  });
  assert.match(await readCommitFileDiff(root, 'git', renamedCommit, merge, addedFile), /\+Unrelated addition/);

  const binaryPath = 'binary.dat';
  writeFileSync(join(root, binaryPath), Buffer.from([0, 1, 2, 0]));
  git('add', '--', binaryPath);
  const binaryCommit = commit('Add binary file');
  const [binaryFile] = await readCommitFiles(root, 'git', binaryCommit, renamedCommit);
  const binary = await readCommitFileComparison(root, 'git', binaryCommit, renamedCommit, binaryFile);
  assert.match(binary.patch, /Binary files .* differ/);
  assert.equal(binary.before, undefined);
  assert.equal(binary.after, undefined);

  writeFileSync(join(root, '.gitattributes'), 'opaque.txt -diff\n');
  writeFileSync(join(root, 'opaque.txt'), 'Text marked as binary by Git\n');
  git('add', '--', '.gitattributes', 'opaque.txt');
  const opaqueCommit = commit('Add text marked as binary');
  const opaque = (await readCommitFiles(root, 'git', opaqueCommit, binaryCommit)).find(file => file.path === 'opaque.txt');
  assert.match((await readCommitFileComparison(root, 'git', opaqueCommit, binaryCommit, opaque)).patch, /Binary files .* differ/);
});

test('branch filters default to the current local branch and remember an empty selection per repository', () => {
  const stored = new Map();
  const storage = {
    get: key => stored.get(key),
    update(key, value) { stored.set(key, value); return Promise.resolve(); },
  };
  const output = { appendLine: assert.fail };
  const filter = new BranchFilter(storage, output);
  const local = { group: 'heads', fullName: 'refs/heads/main', current: true };
  const remote = { group: 'remotes', fullName: 'refs/remotes/origin/main', current: false };
  const tag = { group: 'tags', fullName: 'refs/tags/v1', current: false };
  const refs = [local, remote, tag];
  assert.deepEqual(filter.selected('/repo', refs), [local]);
  assert.equal(filter.change('/repo', refs, tag.fullName, true), false);
  assert.equal(filter.change('/repo', refs, remote.fullName, true), true);
  assert.deepEqual(filter.selected('/repo', refs), [local, remote]);
  assert.equal(filter.change('/repo', refs, local.fullName, false), true);
  assert.equal(filter.change('/repo', refs, remote.fullName, false), true);
  const reopened = new BranchFilter(storage, output);
  assert.deepEqual(reopened.selected('/repo', refs), []);
  assert.deepEqual(reopened.selected('/other', refs), [local]);
});

test('group selection updates only the requested branch group in one write', () => {
  const writes = [];
  const storage = {
    get: () => undefined,
    update(key, value) { writes.push(value); return Promise.resolve(); },
  };
  const filter = new BranchFilter(storage, { appendLine: assert.fail });
  const refs = [
    { group: 'heads', fullName: 'refs/heads/main', current: true },
    { group: 'heads', fullName: 'refs/heads/feature/ui' },
    { group: 'remotes', remote: 'origin', fullName: 'refs/remotes/origin/main' },
    { group: 'remotes', remote: 'backup', fullName: 'refs/remotes/backup/feature/ui' },
    { group: 'tags', fullName: 'refs/tags/v1' },
  ];
  assert.equal(filter.changeGroup('/repo', refs, 'remotes/origin', true), true);
  assert.equal(writes.length, 1);
  assert.deepEqual(filter.selected('/repo', refs), [refs[0], refs[2]]);
  assert.equal(filter.changeGroup('/repo', refs, 'heads', true), true);
  assert.equal(filter.changeGroup('/repo', refs, 'heads', true), false);
  assert.equal(filter.changeGroup('/repo', refs, 'tags', true), false);
  assert.equal(writes.length, 2);
  assert.equal(filter.changeGroup('/repo', refs, 'remotes/backup', true), true);
  assert.deepEqual(filter.selected('/repo', refs), refs.slice(0, 4));
  assert.equal(filter.changeGroup('/repo', refs, 'heads', false), true);
  assert.deepEqual(filter.selected('/repo', refs), refs.slice(2, 4));
  assert.equal(filter.changeGroup('/repo', refs, 'remotes/origin', false), true);
  assert.deepEqual(filter.selected('/repo', refs), [refs[3]]);
  assert.equal(filter.changeGroup('/repo', refs, 'remotes/backup', false), true);
  assert.deepEqual(filter.selected('/repo', refs), []);
  assert.equal(writes.length, 6);
});

test('Command-click selects two commits and replaces the second endpoint', () => {
  const first = nextDiffSelection([], 'a', false);
  const pair = nextDiffSelection(first, 'b', true);
  assert.deepEqual(pair, ['a', 'b']);
  assert.deepEqual(nextDiffSelection(pair, 'c', true), ['a', 'c']);
  assert.deepEqual(nextDiffSelection(pair, 'a', true), ['b']);
  assert.deepEqual(nextDiffSelection(pair, 'a', false), ['a']);
  assert.deepEqual(nextDiffSelection(first, 'a', false), []);
});

test('remembers branch colors across ref changes and workspace reloads', () => {
  const stored = new Map();
  const storage = {
    get: key => stored.get(key),
    update(key, value) { stored.set(key, value); return Promise.resolve(); },
  };
  const output = { appendLine: assert.fail };
  const main = { group: 'heads', fullName: 'refs/heads/main', hash: 'before' };
  const remote = { group: 'remotes', fullName: 'refs/remotes/origin/main', hash: 'before' };
  const tag = { group: 'tags', fullName: 'refs/tags/v1', hash: 'before' };
  const [coloredMain, coloredRemote, unchangedTag] = new BranchColors(storage, output).decorate('/repo', [
    main, remote, tag,
  ]);
  assert.notEqual(coloredMain.color, coloredRemote.color);
  assert.deepEqual(unchangedTag, tag);

  const reopened = new BranchColors(storage, output);
  const [feature, reloadedRemote, movedMain] = reopened.decorate('/repo', [
    { group: 'heads', fullName: 'refs/heads/feature', hash: 'new' },
    remote,
    { ...main, hash: 'after', current: true },
  ]);
  assert.equal(movedMain.color, coloredMain.color);
  assert.equal(reloadedRemote.color, coloredRemote.color);
  assert.ok(![coloredMain.color, coloredRemote.color].includes(feature.color));
});
