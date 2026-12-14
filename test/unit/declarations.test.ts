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
