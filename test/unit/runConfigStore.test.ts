import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { RunConfigContext, RunConfigStore, quoteArg } from '../../src/runConfigStore';

/** In-memory stand-ins for workspaceState and SecretStorage. */
function fakeContext() {
    const state = new Map<string, unknown>();
    const secrets = new Map<string, string>();
    const context: RunConfigContext = {
        workspaceState: {
            get: <T>(key: string, defaultValue: T) => (state.has(key) ? state.get(key) : defaultValue) as T,
            update: async (key, value) => { state.set(key, value); },
        },
        secrets: {
            store: async (key, value) => { secrets.set(key, value); },
            get: async key => secrets.get(key),
            delete: async key => { secrets.delete(key); },
        },
    };
    return { context, state, secrets };
}

test('quoteArg: leaves plain values alone, quotes whitespace, escapes embedded quotes', () => {
    assert.equal(quoteArg('Release'), 'Release');
    assert.equal(quoteArg('a b'), '"a b"');
    assert.equal(quoteArg('say "hi" now'), '"say \\"hi\\" now"');
});

test('buildArgs: renders parameters as --name value, sorted by name', async () => {
    const { context } = fakeContext();
    const store = new RunConfigStore(context);
    await store.setParameter('verbosity', 'quiet');
    await store.setParameter('configuration', 'Release');
    await store.setParameter('message', 'hello world');
    assert.equal(store.buildArgs(), '--configuration Release --message "hello world" --verbosity quiet');
});

test('buildArgs: empty when there are no parameters', () => {
    assert.equal(new RunConfigStore(fakeContext().context).buildArgs(), '');
});

test('setParameter: replaces an existing parameter instead of duplicating it', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('configuration', 'Debug');
    await store.setParameter('configuration', 'Release');
    assert.deepEqual(store.getParameters(), [{ name: 'configuration', value: 'Release' }]);
});

test('removeParameter: removes only the named parameter', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('a', '1');
    await store.setParameter('b', '2');
    await store.removeParameter('a');
    assert.deepEqual(store.getParameters(), [{ name: 'b', value: '2' }]);
});

test('secrets: values go to secret storage, only names reach workspace state', async () => {
    const { context, state, secrets } = fakeContext();
    const store = new RunConfigStore(context);
    await store.setSecret('NuGetApiKey', 's3cret');

    assert.deepEqual(store.getSecretNames(), ['NuGetApiKey']);
    assert.equal(secrets.get('fallout.secret.NuGetApiKey'), 's3cret');
    assert.ok(!JSON.stringify([...state.entries()]).includes('s3cret'), 'secret value leaked into workspace state');
});

test('secrets: names stay unique and sorted', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setSecret('B', '1');
    await store.setSecret('A', '1');
    await store.setSecret('B', '2');
    assert.deepEqual(store.getSecretNames(), ['A', 'B']);
});

test('buildEnv: resolves stored secrets, skips names whose value is gone', async () => {
    const { context, secrets } = fakeContext();
    const store = new RunConfigStore(context);
    await store.setSecret('A', 'one');
    await store.setSecret('B', 'two');
    secrets.delete('fallout.secret.B');
    assert.deepEqual(await store.buildEnv(), { A: 'one' });
});

test('buildArgs never contains secrets', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setSecret('NuGetApiKey', 's3cret');
    await store.setParameter('configuration', 'Release');
    assert.ok(!store.buildArgs().includes('s3cret'));
});

test('removeSecret: deletes value and name', async () => {
    const { context, secrets } = fakeContext();
    const store = new RunConfigStore(context);
    await store.setSecret('A', 'one');
    await store.removeSecret('A');
    assert.deepEqual(store.getSecretNames(), []);
    assert.equal(secrets.size, 0);
});

test('onDidChange: fires on every mutation, stops after dispose', async () => {
    const store = new RunConfigStore(fakeContext().context);
    let fired = 0;
    const subscription = store.onDidChange(() => { fired++; });
    await store.setParameter('a', '1');
    await store.removeParameter('a');
    await store.setSecret('S', 'v');
    await store.removeSecret('S');
    assert.equal(fired, 4);

    subscription.dispose();
    await store.setParameter('b', '2');
    assert.equal(fired, 4);
});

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

test('secrets: a stored secret reaches the environment under its exact declared name, never args', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setSecret('NuGetApiKey', 'k');
    assert.deepEqual(await store.buildEnv(), { NuGetApiKey: 'k' });
    assert.equal(store.buildArgs(), '');
});

test('buildEnv: a plain parameter never reaches the environment', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('NuGetApiKey', 'plain');
    assert.deepEqual(await store.buildEnv(), {});
});

test('setSecret: names match ignoring case, so the stored secret is replaced rather than shadowed', async () => {
    const { context, secrets } = fakeContext();
    const store = new RunConfigStore(context);
    await store.setSecret('NuGetApiKey', 'old');
    await store.setSecret('nugetapikey', 'new');
    assert.deepEqual(store.getSecretNames(), ['NuGetApiKey']);
    assert.deepEqual(await store.buildEnv(), { NuGetApiKey: 'new' });
    assert.equal(secrets.size, 1);
});

test('setSecret: drops a plain parameter of the same name, which would otherwise win over the environment variable', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('nugetapikey', 'plain');
    await store.setParameter('Configuration', 'Release');
    await store.setSecret('NuGetApiKey', 'secret');
    assert.deepEqual(store.getParameters(), [{ name: 'Configuration', value: 'Release' }]);
    assert.equal(store.buildArgs(), '--Configuration Release');
});

test('buildArgs: an array parameter is passed as separate arguments, not one quoted string', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('Targets', 'Compile Pack', true);
    await store.setParameter('Message', 'Compile Pack');
    assert.equal(store.buildArgs(), '--Message "Compile Pack" --Targets Compile Pack');
});

test('setParameter: the array flag is stored only when set', async () => {
    const store = new RunConfigStore(fakeContext().context);
    await store.setParameter('A', 'x');
    await store.setParameter('B', 'x y', true);
    assert.deepEqual(store.getParameters(), [{ name: 'A', value: 'x' }, { name: 'B', value: 'x y', multiple: true }]);
});
