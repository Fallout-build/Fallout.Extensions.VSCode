import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { MigrateHost, createMigrator, promptOnce } from '../../src/migrateFlow';

interface Fake {
    host: MigrateHost;
    calls: string[];
    /** Fires the end of the real run, as the terminal closing would. */
    exit(): void;
}

/** A host that records every step; each `over` entry replaces one behaviour. */
function fakeHost(over: Partial<MigrateHost> = {}): Fake {
    const calls: string[] = [];
    let onExit: (() => void) | undefined;
    const host: MigrateHost = {
        pickRoot: async () => '/repo',
        resolveTool: async () => '/tools/fallout-migrate',
        offerInstall: async () => true,
        install: async () => 0,
        preview: async () => 0,
        confirmMigrate: async () => true,
        startMigration: (_t, _r, exit) => { calls.push('start'); onExit = exit; },
        showLog: () => void calls.push('log'),
        info: m => void calls.push(`info:${m}`),
        error: m => void calls.push(`error:${m}`),
        ...over,
    };
    // Record the steps the default fakes would otherwise hide.
    for (const key of ['pickRoot', 'resolveTool', 'offerInstall', 'install', 'preview', 'confirmMigrate'] as const) {
        const inner = host[key] as (...a: never[]) => Promise<unknown>;
        (host as unknown as Record<string, unknown>)[key] = async (...a: never[]) => { calls.push(key); return inner(...a); };
    }
    return { host, calls, exit: () => onExit?.() };
}

const migrator = (host: MigrateHost) => createMigrator(host, 'fallout-migrate', 'Fallout.Migrate');

test('happy path: preview first, then the real run, then onFinished once it exits', async () => {
    const f = fakeHost();
    let finished = 0;
    await migrator(f.host)(() => finished++);
    assert.deepEqual(f.calls, ['pickRoot', 'resolveTool', 'preview', 'confirmMigrate', 'start']);
    assert.equal(finished, 0);
    f.exit();
    assert.equal(finished, 1);
});

test('the real run never starts without a successful preview', async () => {
    const f = fakeHost({ preview: async () => 1 });
    await migrator(f.host)(() => undefined);
    assert.ok(!f.calls.includes('start'));
    assert.ok(!f.calls.includes('confirmMigrate'));
    assert.ok(f.calls.some(c => c.startsWith('error:') && c.includes('preview failed')));
});

test('Cancel after the preview stops without running the migrator', async () => {
    const f = fakeHost({ confirmMigrate: async () => false });
    await migrator(f.host)(() => undefined);
    assert.ok(!f.calls.includes('start'));
});

test('no root picked: nothing else happens', async () => {
    const f = fakeHost({ pickRoot: async () => undefined });
    await migrator(f.host)(() => undefined);
    assert.deepEqual(f.calls, ['pickRoot']);
});

test('a missing tool is installed, then resolved again, before the preview', async () => {
    let installed = false;
    const f = fakeHost({
        resolveTool: async () => (installed ? '/tools/fallout-migrate' : undefined),
        install: async () => { installed = true; return 0; },
    });
    await migrator(f.host)(() => undefined);
    assert.deepEqual(f.calls.filter(c => c !== 'log'), ['pickRoot', 'resolveTool', 'offerInstall', 'install', 'resolveTool', 'preview', 'confirmMigrate', 'start']);
});

test('declining the install stops there', async () => {
    const f = fakeHost({ resolveTool: async () => undefined, offerInstall: async () => false });
    await migrator(f.host)(() => undefined);
    assert.ok(!f.calls.includes('install'));
    assert.ok(!f.calls.includes('preview'));
});

test('a failed install reports it and never previews', async () => {
    const f = fakeHost({ resolveTool: async () => undefined, install: async () => 1 });
    await migrator(f.host)(() => undefined);
    assert.ok(f.calls.some(c => c.startsWith('error:') && c.includes('installing Fallout.Migrate failed')));
    assert.ok(!f.calls.includes('preview'));
});

test('an install that succeeds but leaves the tool unfindable says to restart', async () => {
    const f = fakeHost({ resolveTool: async () => undefined, install: async () => 0 });
    await migrator(f.host)(() => undefined);
    assert.ok(f.calls.some(c => c.startsWith('error:') && c.includes('Restart VS Code')));
    assert.ok(!f.calls.includes('preview'));
});

test('re-entry is refused while the real migration is still running, and allowed after it exits', async () => {
    const f = fakeHost();
    const migrate = migrator(f.host);
    await migrate(() => undefined);
    await migrate(() => undefined);
    assert.equal(f.calls.filter(c => c === 'preview').length, 1);
    assert.ok(f.calls.some(c => c.startsWith('info:') && c.includes('already in progress')));
    f.exit();
    await migrate(() => undefined);
    assert.equal(f.calls.filter(c => c === 'preview').length, 2);
});

test('re-entry is refused while the setup is still running', async () => {
    let release!: () => void;
    const f = fakeHost({ preview: () => new Promise<number>(r => { release = () => r(1); }) });
    const migrate = migrator(f.host);
    const first = migrate(() => undefined);
    await new Promise(r => setImmediate(r));
    await migrate(() => undefined);
    release();
    await first;
    assert.equal(f.calls.filter(c => c === 'preview').length, 1);
});

test('busy is released after every early return', async () => {
    let previews = 0;
    const f = fakeHost({ preview: async () => { previews++; return 1; } });
    const migrate = migrator(f.host);
    await migrate(() => undefined);
    await migrate(() => undefined);
    assert.equal(previews, 2);
});

test('busy is released when the host throws', async () => {
    let boom = true;
    const f = fakeHost({ pickRoot: async () => { if (boom) { throw new Error('boom'); } return '/repo'; } });
    const migrate = migrator(f.host);
    await assert.rejects(migrate(() => undefined), /boom/);
    boom = false;
    await migrate(() => undefined);
    assert.ok(f.calls.includes('start'));
});

// promptOnce

function memento(initial: string[] = []) {
    let value = initial;
    return { get: () => value, update: async (v: string[]) => { value = v; }, current: () => value };
}

test('prompt: asks once per root, whatever the answer', async () => {
    const state = memento();
    let asked = 0;
    const ask = async () => { asked++; return false; };
    await promptOnce(['/a'], state, ask, async () => undefined);
    await promptOnce(['/a'], state, ask, async () => undefined);
    assert.equal(asked, 1);
    assert.deepEqual(state.current(), ['/a']);
});

test('prompt: a new root is asked about even when another was already prompted', async () => {
    const state = memento(['/a']);
    let asked = 0;
    await promptOnce(['/a', '/b'], state, async () => { asked++; return false; }, async () => undefined);
    assert.equal(asked, 1);
    assert.deepEqual(state.current(), ['/a', '/b']);
});

test('prompt: no roots means no question', async () => {
    let asked = 0;
    await promptOnce([], memento(), async () => { asked++; return true; }, async () => undefined);
    assert.equal(asked, 0);
});

test('prompt: the root is recorded before the question, and only "yes" starts the migration', async () => {
    const state = memento();
    let migrated = 0;
    await promptOnce(['/a'], state, async () => { assert.deepEqual(state.current(), ['/a']); return true; }, async () => { migrated++; });
    await promptOnce(['/b'], state, async () => false, async () => { migrated++; });
    assert.equal(migrated, 1);
});

// The welcome content the extension drives through the `fallout.nukeRepo` context key.

test('manifest: each Build view has a NUKE welcome and a default one, keyed on fallout.nukeRepo', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    for (const view of ['fallout.build', 'fallout.buildExplorer']) {
        const welcomes = (pkg.contributes.viewsWelcome as { view: string; when?: string; contents: string }[]).filter(w => w.view === view);
        const nuke = welcomes.filter(w => w.when === 'fallout.nukeRepo');
        const normal = welcomes.filter(w => w.when === '!fallout.nukeRepo');
        assert.equal(nuke.length, 1, `${view}: one NUKE welcome`);
        assert.equal(normal.length, 1, `${view}: one default welcome`);
        assert.match(nuke[0].contents, /command:fallout\.migrateFromNuke/);
    }
});

test('manifest: the migrate command is contributed', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    assert.ok((pkg.contributes.commands as { command: string }[]).some(c => c.command === 'fallout.migrateFromNuke'));
});
