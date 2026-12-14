import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SUPPORTED_SCHEMA_VERSION, loadDeclarations } from '../../src/graph';
import { RunConfigContext, RunConfigStore } from '../../src/runConfigStore';

// Derived from PR #35 / issues #1, #32, not from the implementation.

function fakeContext() {
    const state = new Map<string, unknown>();
    const secrets = new Map<string, string>();
    const context: RunConfigContext = {
        workspaceState: {
            get: <T>(key: string, d: T) => (state.has(key) ? state.get(key) : d) as T,
            update: async (k, v) => { state.set(k, v); },
        },
        secrets: { store: async (k, v) => { secrets.set(k, v); }, get: async k => secrets.get(k), delete: async k => { secrets.delete(k); } },
    };
    return { context, state, secrets };
}

function ws(raw: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fallout-spec-'));
    fs.mkdirSync(path.join(root, '.fallout'));
    fs.writeFileSync(path.join(root, '.fallout', 'build.schema.json'), raw);
    return root;
}
const props = (properties: unknown, definitions: unknown = {}) => JSON.stringify({ definitions, allOf: [{ properties }] });

// ---- #32: verbosity levels from schema, older builds keep working ----
test('verbosity: 10.5 schema offers Information; older schema does not', () => {
    const v = (levels: string[]) => JSON.stringify({ definitions: { Verbosity: { enum: levels } }, allOf: [{ properties: {} }] });
    assert.ok(loadDeclarations(ws(v(['Verbose', 'Normal', 'Information', 'Minimal', 'Quiet']))).verbosityLevels.includes('Information'));
    assert.ok(!loadDeclarations(ws(v(['Verbose', 'Normal', 'Minimal', 'Quiet']))).verbosityLevels.includes('Information'));
});

test('verbosity: schema without a Verbosity definition yields no levels (unknown, not a hard-coded list)', () => {
    assert.deepEqual(loadDeclarations(ws(props({ A: { type: 'string' } }))).verbosityLevels, []);
});

test('verbosity: levels still load when the graph supplies parameters and no schema parameters exist', () => {
    const root = ws(JSON.stringify({ definitions: { Verbosity: { enum: ['Quiet'] } } }));
    assert.deepEqual(loadDeclarations(root, { version: SUPPORTED_SCHEMA_VERSION, targets: [], parameters: [{ name: 'X', secret: false }] }).verbosityLevels, ['Quiet']);
});

// ---- Principle III: odd shapes must degrade to "unknown", never throw ----
for (const [label, raw] of [
    ['JSON null', 'null'],
    ['JSON array', '[]'],
    ['JSON string', '"x"'],
    ['empty file', ''],
    ['allOf is not an array', '{"allOf":{}}'],
    ['properties is null', '{"allOf":[{"properties":null}]}'],
    ['a property value is null', props({ A: null })],
    ['a $ref to a missing definition', props({ A: { $ref: '#/definitions/Nope' } })],
    ['an external $ref', props({ A: { $ref: 'other.json#/x' } })],
    ['enum is empty', props({ A: { enum: [] } })],
    ['Verbosity enum is not an array', JSON.stringify({ definitions: { Verbosity: { enum: 'Quiet' } } })],
] as const) {
    test(`loadDeclarations: ${label} does not throw and yields arrays`, () => {
        const d = loadDeclarations(ws(raw));
        assert.ok(Array.isArray(d.parameters), 'parameters is an array');
        assert.ok(Array.isArray(d.verbosityLevels), 'verbosityLevels is an array');
    });
}

test('loadDeclarations: secret marker is matched only on string defaults', () => {
    const p = loadDeclarations(ws(props({ A: { default: 5 }, B: { default: ['Secrets must be entered via x'] }, C: { default: 'plain' } }))).parameters;
    assert.deepEqual(p.map(x => x.secret), [false, false, false]);
});

test('loadDeclarations: a parameter is not a secret merely because its description mentions secrets', () => {
    const p = loadDeclarations(ws(props({ A: { description: 'Secrets must be entered via nothing' } }))).parameters;
    assert.equal(p[0].secret, false);
});

test('loadDeclarations: graph parameters carry a secret flag through untouched', () => {
    const decl = [{ name: 'Tok', secret: true }, { name: 'Cfg', secret: false, values: ['A'] }];
    const root = ws(props({ Other: {} }));
    assert.deepEqual(loadDeclarations(root, { version: SUPPORTED_SCHEMA_VERSION, targets: [], parameters: decl }).parameters, decl);
});

test('loadDeclarations: graph without parameters[] falls back to the schema', () => {
    const root = ws(props({ Other: {} }));
    assert.deepEqual(loadDeclarations(root, { version: SUPPORTED_SCHEMA_VERSION, targets: [] }).parameters.map(p => p.name), ['Other']);
});

test('loadDeclarations: .fallout schema wins over legacy .nuke when both exist', () => {
    const root = ws(props({ New: {} }));
    fs.mkdirSync(path.join(root, '.nuke'));
    fs.writeFileSync(path.join(root, '.nuke', 'build.schema.json'), props({ Old: {} }));
    assert.deepEqual(loadDeclarations(root).parameters.map(p => p.name), ['New']);
});

// ---- store: blank clears, case-insensitive names, no "--name " ----
test('setParameter: empty value clears an existing parameter', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('Configuration', 'Release');
    await store.setParameter('Configuration', '');
    assert.deepEqual(store.getParameters(), []);
    assert.equal(store.buildArgs(), '');
});

test('setParameter: whitespace-only value clears, and a blank never stores a new row', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('A', 'x');
    await store.setParameter('A', '   ');
    await store.setParameter('B', '');
    assert.deepEqual(store.getParameters(), []);
});

test('setParameter: names match ignoring case, last write wins', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('configuration', 'Debug');
    await store.setParameter('Configuration', 'Release');
    assert.equal(store.getParameters().length, 1);
    assert.equal(store.getParameters()[0].value, 'Release');
});

test('removeParameter: matches ignoring case', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('Configuration', 'Debug');
    await store.removeParameter('CONFIGURATION');
    assert.deepEqual(store.getParameters(), []);
});

test('setParameter: surrounding whitespace in value is trimmed', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('A', '  v  ');
    assert.equal(store.buildArgs(), '--A v');
});

test('buildArgs: a blank value already in workspace state (older extension) is never emitted as "--name "', () => {
    const { context, state } = fakeContext();
    state.set('fallout.parameters', [{ name: 'A', value: '' }, { name: 'B', value: '  ' }, { name: 'C', value: 'x' }]);
    assert.equal(new RunConfigStore(context).buildArgs(), '--C x');
});

test('verbosity is passed as --verbosity <level>', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('verbosity', 'Information');
    assert.equal(store.buildArgs(), '--verbosity Information');
});

test('onDidChange fires when a blank value clears a parameter', async () => {
    const store = new RunConfigStore(fakeContext().context);
    let n = 0; store.onDidChange(() => { n++; });
    await store.setParameter('A', 'x');
    await store.setParameter('A', '');
    assert.equal(n, 2);
});

// ---- secrets ----
test('secrets: a stored secret reaches the environment under its exact declared name, never args', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setSecret('NuGetApiKey', 'k');
    assert.deepEqual(await store.buildEnv(), { NuGetApiKey: 'k' });
    assert.equal(store.buildArgs(), '');
});

test('secrets: a stored parameter whose name matches a secret is not duplicated into env', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('NuGetApiKey', 'plain');
    assert.deepEqual(await store.buildEnv(), {});
});
