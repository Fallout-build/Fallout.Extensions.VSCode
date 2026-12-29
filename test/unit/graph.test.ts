import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BuildGraph, STATUS_STYLE, SUPPORTED_SCHEMA_VERSION, TARGET_STATUSES, compatibilityMessage, loadGraph, loadGraphKeeping, locateGraphFile, statusOf, toMermaid } from '../../src/graph';

// Compiled to out-test/test/unit, so the repo root is three levels up.
const fixtures = path.resolve(__dirname, '../../../test/fixtures');

type Target = BuildGraph['targets'][number];

const target = (name: string, over: Partial<Target> = {}): Target =>
    ({ name, default: false, listed: true, dependsOn: [], after: [], triggeredBy: [], triggers: [], ...over });

const graph = (targets: Target[], over: Partial<BuildGraph> = {}): BuildGraph =>
    ({ version: SUPPORTED_SCHEMA_VERSION, targets, ...over });

test('toMermaid: dependsOn is solid, prerequisite -> dependent', () => {
    const out = toMermaid(graph([target('A'), target('B', { dependsOn: ['A'] })]));
    assert.match(out, /^ {2}A --> B$/m);
});

test('toMermaid: after is dashed', () => {
    const out = toMermaid(graph([target('A'), target('B', { after: ['A'] })]));
    assert.match(out, /^ {2}A -\.-> B$/m);
});

test('toMermaid: triggers is thick, and triggeredBy adds no duplicate edge', () => {
    const out = toMermaid(graph([target('A', { triggers: ['B'] }), target('B', { triggeredBy: ['A'] })]));
    assert.match(out, /^ {2}A ==> B$/m);
    assert.equal(out.split('\n').filter(l => l.includes('==>')).length, 1);
});

test('toMermaid: marks default and unlisted targets', () => {
    const out = toMermaid(graph([target('A', { default: true }), target('B', { listed: false })]));
    assert.match(out, /class A defaultTarget/);
    assert.match(out, /class B unlisted/);
});

test('toMermaid: omits class lines when nothing is default or unlisted', () => {
    const out = toMermaid(graph([target('A')]));
    assert.doesNotMatch(out, /^ {2}class /m);
});

test('statusOf: every status the framework emits is recognised', () => {
    for (const status of TARGET_STATUSES) {
        assert.equal(statusOf(target('A', { status })), status);
    }
    assert.deepEqual([...TARGET_STATUSES], ['queued', 'running', 'succeeded', 'failed', 'skipped']);
});

test('statusOf: null, absent and unknown values mean no status', () => {
    assert.equal(statusOf(target('A', { status: null })), undefined);
    assert.equal(statusOf(target('A')), undefined);
    assert.equal(statusOf(target('A', { status: 'paused' })), undefined);
    assert.equal(statusOf(target('A', { status: 'Running' })), undefined); // case-sensitive, as emitted
});

test('toMermaid: each status gets its class, grouped per status', () => {
    const out = toMermaid(graph([
        target('A', { status: 'succeeded' }), target('B', { status: 'succeeded' }),
        target('C', { status: 'running' }), target('D', { status: 'failed' }),
        target('E', { status: 'queued' }), target('F', { status: 'skipped' }),
    ]));
    assert.match(out, new RegExp(`^ {2}class A,B statusSucceeded$`, 'm'));
    assert.match(out, new RegExp(`^ {2}class C statusRunning$`, 'm'));
    assert.match(out, new RegExp(`^ {2}class D statusFailed$`, 'm'));
    assert.match(out, new RegExp(`^ {2}class E statusQueued$`, 'm'));
    assert.match(out, new RegExp(`^ {2}class F statusSkipped$`, 'm'));
    for (const cls of ['statusQueued', 'statusRunning', 'statusSucceeded', 'statusFailed', 'statusSkipped']) {
        assert.match(out, new RegExp(`^ {2}classDef ${cls} `, 'm'), `${cls} is defined`);
    }
    // The bold border means "default target"; no status may borrow it.
    assert.doesNotMatch(out, /classDef status\w+ .*stroke-width/);
});

test('toMermaid: a status prefixes its glyph to the label; no status leaves the label plain', () => {
    const out = toMermaid(graph([
        target('A', { status: 'succeeded' }), target('B', { status: 'failed' }), target('C', { status: 'running' }),
        target('D', { status: 'queued' }), target('E', { status: 'skipped' }), target('F'), target('G', { status: null }),
    ]));
    assert.match(out, /^ {2}A\["✓ A"\]$/m);
    assert.match(out, /^ {2}B\["✗ B"\]$/m);
    assert.match(out, /^ {2}C\["▶ C"\]$/m);
    assert.match(out, /^ {2}D\["○ D"\]$/m);
    assert.match(out, /^ {2}E\["⊘ E"\]$/m);
    assert.match(out, /^ {2}F\["F"\]$/m);
    assert.match(out, /^ {2}G\["G"\]$/m);
    assert.equal(new Set(Object.values(STATUS_STYLE).map(v => v.glyph)).size, 5, 'every status has its own glyph');
});

test('toMermaid: null, absent and unknown status add no status class', () => {
    const out = toMermaid(graph([target('A', { status: null }), target('B'), target('C', { status: 'paused' })]));
    assert.doesNotMatch(out, /^ {2}class /m);
});

test('toMermaid: a status class and the default marker can sit on the same target', () => {
    const out = toMermaid(graph([target('A', { default: true, status: 'running' })]));
    assert.match(out, /^ {2}class A defaultTarget$/m);
    assert.match(out, new RegExp(`^ {2}class A statusRunning$`, 'm'));
});

test('compatibilityMessage: matching line is silent, patch and prerelease ignored', () => {
    assert.equal(compatibilityMessage(graph([], { falloutVersion: '10.4.0' }), '10.4.37'), undefined);
    assert.equal(compatibilityMessage(graph([], { falloutVersion: '10.4.2-rc.1' }), '10.4.0'), undefined);
});

test('compatibilityMessage: major.minor drift warns', () => {
    assert.match(compatibilityMessage(graph([], { falloutVersion: '10.5.0' }), '10.4.0')!, /10\.5\.0.*10\.4\.0/);
    assert.match(compatibilityMessage(graph([], { falloutVersion: '11.0.0' }), '10.4.0')!, /11\.0\.0/);
});

test('compatibilityMessage: unknown schema version is the hard gate', () => {
    assert.match(compatibilityMessage(graph([], { version: 99, falloutVersion: '10.4.0' }), '10.4.0')!, /schema v99/);
});

test('compatibilityMessage: missing falloutVersion is silent', () => {
    assert.equal(compatibilityMessage(graph([]), '10.4.0'), undefined);
});

test('locateGraphFile: finds .fallout/temp', () => {
    const root = path.join(fixtures, 'workspace');
    assert.deepEqual(locateGraphFile([root]), { root, file: path.join(root, '.fallout', 'temp', 'build-graph.json') });
});

test('locateGraphFile: falls back to legacy .nuke/temp, prefers .fallout, searches roots in order', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fallout-graph-'));
    try {
        const legacy = path.join(tmp, 'legacy');
        const both = path.join(tmp, 'both');
        const empty = path.join(tmp, 'empty');
        for (const [root, dir] of [[legacy, '.nuke'], [both, '.nuke'], [both, '.fallout']]) {
            fs.mkdirSync(path.join(root, dir, 'temp'), { recursive: true });
            fs.writeFileSync(path.join(root, dir, 'temp', 'build-graph.json'), '{}');
        }
        fs.mkdirSync(empty);

        assert.equal(locateGraphFile([legacy])?.file, path.join(legacy, '.nuke', 'temp', 'build-graph.json'));
        assert.equal(locateGraphFile([both])?.file, path.join(both, '.fallout', 'temp', 'build-graph.json'));
        assert.equal(locateGraphFile([empty, legacy])?.root, legacy);
        assert.equal(locateGraphFile([empty]), undefined);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('loadGraph: parses the fixture graph', () => {
    const loaded = loadGraph(locateGraphFile([path.join(fixtures, 'workspace')])!);
    assert.equal(loaded.version, SUPPORTED_SCHEMA_VERSION);
    assert.equal(loaded.targets.length, 5);
    assert.deepEqual(loaded.targets.find(t => t.name === 'Compile')?.triggers, ['Pack']);
});

test('loadGraphKeeping: a half-written file keeps the last good graph', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fallout-graph-'));
    try {
        const file = path.join(dir, 'build-graph.json');
        const good = graph([target('A', { status: 'running' })]);
        fs.writeFileSync(file, JSON.stringify(good));
        const source = { root: dir, file };
        const first = loadGraphKeeping(source, undefined);
        assert.equal(first.targets[0].name, 'A');

        fs.writeFileSync(file, '');                       // truncated, as in the instant before the rewrite
        assert.equal(loadGraphKeeping(source, first), first);
        fs.writeFileSync(file, '{"version":1,"targets":[{"name":'); // cut off mid-write
        assert.equal(loadGraphKeeping(source, first), first);

        fs.writeFileSync(file, JSON.stringify(graph([target('A', { status: 'succeeded' })])));
        assert.equal(loadGraphKeeping(source, first).targets[0].status, 'succeeded'); // the finished write wins
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('loadGraphKeeping: with nothing earlier to keep, a bad file still throws', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fallout-graph-'));
    try {
        const file = path.join(dir, 'build-graph.json');
        fs.writeFileSync(file, '{not json');
        assert.throws(() => loadGraphKeeping({ root: dir, file }, undefined));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
