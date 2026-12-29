import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BuildGraph, SUPPORTED_SCHEMA_VERSION, loadDeclarations } from '../../src/graph';

/** A workspace root holding `.fallout/build.schema.json` (or the legacy `.nuke` path). */
function workspaceWith(schema: unknown, dir = '.fallout', raw?: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fallout-decl-'));
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'build.schema.json'), raw ?? JSON.stringify(schema));
    return root;
}

const schema = {
    definitions: {
        Configuration: { type: 'string', enum: ['Debug', 'Release'] },
        Verbosity: { type: 'string', enum: ['Verbose', 'Normal', 'Minimal', 'Quiet'] },
    },
    allOf: [
        {
            properties: {
                Zeta: { type: 'string', description: 'Last alphabetically' },
                Configuration: { $ref: '#/definitions/Configuration', description: 'Build configuration' },
                Targets: { type: 'array', items: { $ref: '#/definitions/Configuration' } },
                ApiKey: { type: 'string', default: 'Secrets must be entered via \'nuke :secrets [profile]\'' },
            },
        },
        { $ref: '#/definitions/FalloutBuild' },
    ],
};

const emptyGraph = (over: Partial<BuildGraph> = {}): BuildGraph =>
    ({ version: SUPPORTED_SCHEMA_VERSION, targets: [], ...over });

test('loadDeclarations: no root or no schema file yields empty declarations', () => {
    assert.deepEqual(loadDeclarations(undefined), { parameters: [], verbosityLevels: [] });
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'fallout-decl-'));
    assert.deepEqual(loadDeclarations(empty), { parameters: [], verbosityLevels: [] });
});

test('loadDeclarations: parameters come from the schema, sorted by name', () => {
    const { parameters } = loadDeclarations(workspaceWith(schema));
    assert.deepEqual(parameters.map(p => p.name), ['ApiKey', 'Configuration', 'Targets', 'Zeta']);
});

test('loadDeclarations: a $ref to an enum yields its values and description', () => {
    const { parameters } = loadDeclarations(workspaceWith(schema));
    const config = parameters.find(p => p.name === 'Configuration');
    assert.deepEqual(config?.values, ['Debug', 'Release']);
    assert.equal(config?.description, 'Build configuration');
});

test('loadDeclarations: array parameters take the values of their item enum', () => {
    const { parameters } = loadDeclarations(workspaceWith(schema));
    assert.deepEqual(parameters.find(p => p.name === 'Targets')?.values, ['Debug', 'Release']);
});

test('loadDeclarations: free-text parameters have no values', () => {
    const { parameters } = loadDeclarations(workspaceWith(schema));
    assert.equal(parameters.find(p => p.name === 'Zeta')?.values, undefined);
});

test('loadDeclarations: the framework\'s secret placeholder default marks a secret', () => {
    const { parameters } = loadDeclarations(workspaceWith(schema));
    assert.equal(parameters.find(p => p.name === 'ApiKey')?.secret, true);
    assert.equal(parameters.find(p => p.name === 'Zeta')?.secret, false);
});

test('loadDeclarations: verbosity levels come from the schema definition', () => {
    assert.deepEqual(loadDeclarations(workspaceWith(schema)).verbosityLevels, ['Verbose', 'Normal', 'Minimal', 'Quiet']);
});

test('loadDeclarations: falls back to the legacy .nuke schema location', () => {
    const { parameters } = loadDeclarations(workspaceWith(schema, '.nuke'));
    assert.equal(parameters.length, 4);
});

test('loadDeclarations: parameters[] in the graph win over the schema; verbosity still comes from the schema', () => {
    const fromGraph = [{ name: 'Only', secret: false }];
    const result = loadDeclarations(workspaceWith(schema), emptyGraph({ parameters: fromGraph }));
    assert.deepEqual(result.parameters, fromGraph);
    assert.equal(result.verbosityLevels.length, 4);
});

test('loadDeclarations: a schema caught mid-write is treated as absent, not an error', () => {
    const root = workspaceWith(undefined, '.fallout', '{ "definitions": ');
    assert.deepEqual(loadDeclarations(root), { parameters: [], verbosityLevels: [] });
});

test('loadDeclarations: an empty parameters[] in the graph falls back to the schema', () => {
    const { parameters } = loadDeclarations(workspaceWith(schema), emptyGraph({ parameters: [] }));
    assert.equal(parameters.length, 4);
});

const ws = (raw: string): string => workspaceWith(undefined, '.fallout', raw);
const props = (properties: unknown, definitions: unknown = {}) => JSON.stringify({ definitions, allOf: [{ properties }] });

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

// Odd shapes must degrade to "unknown", never throw.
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

test('loadDeclarations: graph parameters without values borrow them from the schema, matching names ignoring case', () => {
    const root = ws(props({ configuration: { enum: ['Debug', 'Release'] } }));
    const graph = emptyGraph({ parameters: [{ name: 'Configuration', secret: false }, { name: 'Other', secret: false }] });
    const { parameters } = loadDeclarations(root, graph);
    assert.deepEqual(parameters.map(p => p.values), [['Debug', 'Release'], undefined]);
});

test('loadDeclarations: values the graph does send are not overridden by the schema', () => {
    const root = ws(props({ Configuration: { enum: ['Debug', 'Release'] } }));
    const graph = emptyGraph({ parameters: [{ name: 'Configuration', secret: false, values: ['Only'] }] });
    assert.deepEqual(loadDeclarations(root, graph).parameters[0].values, ['Only']);
});

test('loadDeclarations: an array parameter is marked multiple, a scalar is not', () => {
    const { parameters } = loadDeclarations(workspaceWith(schema));
    assert.equal(parameters.find(p => p.name === 'Targets')?.multiple, true);
    assert.equal(parameters.find(p => p.name === 'Configuration')?.multiple, undefined);
});

test('loadDeclarations: graph parameters borrow multiple from the schema too', () => {
    const graph = emptyGraph({ parameters: [{ name: 'targets', secret: false }] });
    const [parameter] = loadDeclarations(workspaceWith(schema), graph).parameters;
    assert.deepEqual([parameter.multiple, parameter.values], [true, ['Debug', 'Release']]);
});
