import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Browser, Page, chromium } from 'playwright-core';
import { RunConfigStore, RunConfigViewProvider } from '../../src/runConfig';
import { BuildDeclarations } from '../../src/graph';

// The page HTML is obtained by resolving the real provider against a fake webview; `vscode` is only a type import.
const ORIGIN = 'http://webview.test';
let browser: Browser;

before(async () => {
    const channels = process.env.PLAYWRIGHT_CHANNEL ? [process.env.PLAYWRIGHT_CHANNEL] : ['chrome', 'msedge'];
    for (const channel of channels) {
        try { browser = await chromium.launch({ channel }); return; } catch { /* try next */ }
    }
    throw new Error('no browser; install Chrome/Edge or set PLAYWRIGHT_CHANNEL');
});
after(async () => { await browser?.close(); });

function pageHtml(): string {
    const store = new RunConfigStore({
        workspaceState: { get: <T>(_k: string, d: T) => d, update: async () => {} },
        secrets: { store: async () => {}, get: async () => undefined, delete: async () => {} },
    });
    const provider = new RunConfigViewProvider(store, [], () => ({ parameters: [], verbosityLevels: [] }));
    let html = '';
    provider.resolveWebviewView({ webview: { options: {}, set html(h: string) { html = h; }, get html() { return html; }, cspSource: ORIGIN, onDidReceiveMessage: () => ({ dispose() {} }), postMessage: async () => true } } as any);
    return html;
}

// Dispatches the message event directly: the page's listener runs synchronously, so nothing needs to wait.
function sendState(page: Page, state: { parameters?: { name: string; value: string }[]; secretNames?: string[]; declared?: BuildDeclarations }) {
    return page.evaluate(s => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', parameters: [], secretNames: [], declared: { parameters: [], verbosityLevels: [] }, ...s } })), state as any);
}

async function open(state: { parameters?: { name: string; value: string }[]; secretNames?: string[]; declared?: BuildDeclarations }) {
    const page: Page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
        (window as any).__posted = [];
        (window as any).acquireVsCodeApi = () => ({ postMessage: (m: unknown) => (window as any).__posted.push(m) });
    });
    const html = pageHtml();
    await page.route(`${ORIGIN}/**`, r => r.fulfill({ body: html, contentType: 'text/html' }));
    await page.goto(`${ORIGIN}/`);
    await sendState(page, state);
    return { page, errors, sendState: (s: Parameters<typeof sendState>[1]) => sendState(page, s), posted: () => page.evaluate(() => (window as any).__posted.slice(1)) as Promise<any[]> };
}

const decl = (over: Partial<BuildDeclarations> = {}): BuildDeclarations => ({ parameters: [], verbosityLevels: [], ...over });

test('declared parameters are listed up front, with description as tooltip', async () => {
    const { page, errors } = await open({ declared: decl({ parameters: [{ name: 'Zed', secret: false, description: 'tip' }] }) });
    try {
        assert.equal(await page.locator('#declaredParams .name').innerText(), 'Zed');
        assert.equal(await page.locator('#declaredParams .name').getAttribute('title'), 'tip');
        assert.deepEqual(errors, []);
    } finally { await page.close(); }
});

test('enum-valued parameter renders a drop-down with a default option and its values', async () => {
    const { page } = await open({ declared: decl({ parameters: [{ name: 'Configuration', secret: false, values: ['Debug', 'Release'] }] }) });
    try {
        assert.deepEqual(await page.locator('#declaredParams select option').allInnerTexts(), ['(default)', 'Debug', 'Release']);
    } finally { await page.close(); }
});

test('choosing the default option on a drop-down posts a blank value, which the store treats as clear', async () => {
    const { page, posted } = await open({ parameters: [{ name: 'Configuration', value: 'Release' }], declared: decl({ parameters: [{ name: 'Configuration', secret: false, values: ['Debug', 'Release'] }] }) });
    try {
        await page.locator('#declaredParams select').selectOption('');
        assert.deepEqual(await posted(), [{ type: 'setParameter', name: 'Configuration', value: '' }]);
    } finally { await page.close(); }
});

test('clearing a free-text declared parameter posts a blank value, which the store treats as clear', async () => {
    const { page, posted } = await open({ parameters: [{ name: 'Msg', value: 'hi' }], declared: decl({ parameters: [{ name: 'Msg', secret: false }] }) });
    try {
        await page.locator('#declaredParams input').fill('   ');
        await page.locator('#declaredParams input').dispatchEvent('change');
        assert.deepEqual(await posted(), [{ type: 'setParameter', name: 'Msg', value: '   ' }]);
    } finally { await page.close(); }
});

test('stored value matches declared name ignoring case, so it is not duplicated as a free-form row', async () => {
    const { page } = await open({ parameters: [{ name: 'configuration', value: 'Release' }], declared: decl({ parameters: [{ name: 'Configuration', secret: false }] }) });
    try {
        assert.equal(await page.locator('#declaredParams input').inputValue(), 'Release');
        assert.equal(await page.locator('#params .row').count(), 0);
    } finally { await page.close(); }
});

test('free-form rows remain for undeclared stored parameters', async () => {
    const { page } = await open({ parameters: [{ name: 'Extra', value: '1' }], declared: decl({ parameters: [{ name: 'A', secret: false }] }) });
    try { assert.equal(await page.locator('#params .row .name').innerText(), 'Extra'); } finally { await page.close(); }
});

test('with no declarations the view is free-form and the verbosity block is hidden', async () => {
    const { page } = await open({ parameters: [{ name: 'Extra', value: '1' }] });
    try {
        assert.equal(await page.locator('#verbosityBlock').isHidden(), true);
        assert.equal(await page.locator('#params .row').count(), 1);
    } finally { await page.close(); }
});

test('verbosity drop-down lists exactly the schema levels (+ default); Information only when declared', async () => {
    const a = await open({ declared: decl({ verbosityLevels: ['Verbose', 'Normal', 'Minimal', 'Quiet'] }) });
    const b = await open({ declared: decl({ verbosityLevels: ['Verbose', 'Normal', 'Information', 'Minimal', 'Quiet'] }) });
    try {
        assert.ok(!(await a.page.locator('#verbosity option').allInnerTexts()).includes('Information'));
        assert.ok((await b.page.locator('#verbosity option').allInnerTexts()).includes('Information'));
    } finally { await a.page.close(); await b.page.close(); }
});

test('choosing a verbosity level posts setParameter verbosity', async () => {
    const { page, posted } = await open({ declared: decl({ verbosityLevels: ['Quiet', 'Normal'] }) });
    try {
        await page.locator('#verbosity').selectOption('Quiet');
        assert.deepEqual(await posted(), [{ type: 'setParameter', name: 'verbosity', value: 'Quiet' }]);
    } finally { await page.close(); }
});

test('stored verbosity is not shown as a free-form row when the drop-down exists', async () => {
    const { page } = await open({ parameters: [{ name: 'verbosity', value: 'Quiet' }], declared: decl({ verbosityLevels: ['Quiet'] }) });
    try {
        assert.equal(await page.locator('#params .row').count(), 0);
        assert.equal(await page.locator('#verbosity').inputValue(), 'Quiet');
    } finally { await page.close(); }
});

test('a stored verbosity differing only in case from a listed level is selected, not marked unsupported', async () => {
    const { page } = await open({ parameters: [{ name: 'verbosity', value: 'quiet' }], declared: decl({ verbosityLevels: ['Verbose', 'Quiet'] }) });
    try {
        assert.ok(!(await page.locator('#verbosity option').allInnerTexts()).some(t => t.includes('unsupported')));
    } finally { await page.close(); }
});

test('a stored value the build no longer lists stays visible, marked unsupported', async () => {
    const { page } = await open({ parameters: [{ name: 'verbosity', value: 'Information' }], declared: decl({ verbosityLevels: ['Quiet'] }) });
    try { assert.ok((await page.locator('#verbosity option').allInnerTexts()).includes('Information (unsupported)')); } finally { await page.close(); }
});

test('declared secret reads "not set" until stored, then shows a mask and no input', async () => {
    const d = decl({ parameters: [{ name: 'NuGetApiKey', secret: true }] });
    const unset = await open({ declared: d });
    const set = await open({ declared: d, secretNames: ['NuGetApiKey'] });
    try {
        assert.equal(await unset.page.locator('#declaredSecrets input').getAttribute('placeholder'), 'not set');
        assert.equal(await unset.page.locator('#declaredSecrets input').getAttribute('type'), 'password');
        assert.equal(await set.page.locator('#declaredSecrets input').count(), 0);
        assert.equal(await set.page.locator('#declaredSecrets .secret-val').count(), 1);
    } finally { await unset.page.close(); await set.page.close(); }
});

test('a declared secret is not listed under Parameters', async () => {
    const { page } = await open({ declared: decl({ parameters: [{ name: 'Tok', secret: true }] }) });
    try { assert.equal(await page.locator('#declaredParams .row').count(), 0); } finally { await page.close(); }
});

test('setting an empty secret value posts nothing', async () => {
    const { page, posted } = await open({ declared: decl({ parameters: [{ name: 'Tok', secret: true }] }) });
    try {
        await page.locator('#declaredSecrets button').click();
        assert.deepEqual(await posted(), []);
    } finally { await page.close(); }
});

test('a stored plain parameter whose name is now a declared secret stays visible (it is still passed as --name value)', async () => {
    const { page } = await open({ parameters: [{ name: 'NuGetApiKey', value: 'plain-text' }], declared: decl({ parameters: [{ name: 'NuGetApiKey', secret: true }] }) });
    try {
        const text = await page.locator('body').innerText();
        const inputs = await page.locator('input').evaluateAll(els => els.map(e => (e as HTMLInputElement).value));
        assert.ok(inputs.includes('plain-text') || text.includes('plain-text'), 'plain-text param hidden from the user but still passed to the build');
    } finally { await page.close(); }
});

test('a stored secret matches its declaration ignoring case, and removal targets the stored name', async () => {
    const { page, posted } = await open({ declared: decl({ parameters: [{ name: 'NuGetApiKey', secret: true }] }), secretNames: ['nugetapikey'] });
    try {
        assert.equal(await page.locator('#declaredSecrets input').count(), 0);
        assert.equal(await page.locator('#declaredSecrets .secret-val').count(), 1);
        assert.equal(await page.locator('#secrets .row').count(), 0, 'no duplicate free-form row');
        await page.locator('#declaredSecrets button.icon').click();
        assert.deepEqual((await posted()).at(-1), { type: 'removeSecret', name: 'nugetapikey' });
    } finally { await page.close(); }
});

test('a new state message keeps a secret typed but not yet set, and focus', async () => {
    const d = decl({ parameters: [{ name: 'Tok', secret: true }, { name: 'Msg', secret: false }] });
    const { page, sendState } = await open({ declared: d });
    try {
        const secret = page.locator('#declaredSecrets input');
        await secret.fill('typed-not-set');
        await secret.focus();
        await sendState({ declared: d, parameters: [{ name: 'Msg', value: 'hi' }] });
        assert.equal(await secret.inputValue(), 'typed-not-set');
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Tok');
        assert.equal(await page.locator('#declaredParams input').inputValue(), 'hi');
    } finally { await page.close(); }
});

test('a new state message does not overwrite a declared parameter while the user is typing in it', async () => {
    const d = decl({ parameters: [{ name: 'Msg', secret: false }] });
    const { page, sendState } = await open({ declared: d });
    try {
        const input = page.locator('#declaredParams input');
        await input.fill('half-typed');
        await input.focus();
        await sendState({ declared: d, parameters: [{ name: 'Msg', value: 'stored' }] });
        assert.equal(await input.inputValue(), 'half-typed');
    } finally { await page.close(); }
});

test('rows are reused across state messages and removed when their parameter goes', async () => {
    const d = decl({ parameters: [] });
    const { page, sendState } = await open({ declared: d, parameters: [{ name: 'A', value: '1' }, { name: 'B', value: '2' }] });
    try {
        await page.locator('#params .row').first().evaluate(row => { (row as any).marker = 'kept'; });
        await sendState({ declared: d, parameters: [{ name: 'A', value: '1' }] });
        assert.equal(await page.locator('#params .row').count(), 1);
        assert.equal(await page.locator('#params .row').first().evaluate(row => (row as any).marker), 'kept');
    } finally { await page.close(); }
});

test('inputs carry an aria-label with the parameter name', async () => {
    const d = decl({ parameters: [{ name: 'Msg', secret: false }, { name: 'Cfg', secret: false, values: ['A'] }, { name: 'Tok', secret: true }] });
    const { page } = await open({ declared: d, parameters: [{ name: 'Extra', value: 'x' }] });
    try {
        const labels = await page.locator('#declaredParams [aria-label], #params input[aria-label], #declaredSecrets input[aria-label]').evaluateAll(els => els.map(e => e.getAttribute('aria-label')));
        assert.deepEqual(labels.sort(), ['Cfg', 'Extra', 'Msg', 'Tok']);
    } finally { await page.close(); }
});

test('an array parameter renders one checkbox per value and posts the ticked values as an array', async () => {
    const d = decl({ parameters: [{ name: 'Targets', secret: false, multiple: true, values: ['Compile', 'Pack', 'Test'] }] });
    const { page, posted } = await open({ declared: d, parameters: [{ name: 'Targets', value: 'compile', multiple: true } as any] });
    try {
        assert.equal(await page.locator('#declaredParams select').count(), 0);
        assert.deepEqual(await page.locator('#declaredParams input[type=checkbox]').evaluateAll(els => els.map(e => (e as HTMLInputElement).checked)), [true, false, false]);
        await page.locator('#declaredParams input[value=Pack]').check();
        assert.deepEqual(await posted(), [{ type: 'setParameter', name: 'Targets', value: 'Compile Pack', multiple: true }]);
    } finally { await page.close(); }
});

test('an array parameter keeps a stored value the build no longer lists, marked unsupported', async () => {
    const d = decl({ parameters: [{ name: 'Targets', secret: false, multiple: true, values: ['Compile'] }] });
    const { page } = await open({ declared: d, parameters: [{ name: 'Targets', value: 'Compile Gone', multiple: true } as any] });
    try {
        assert.deepEqual(await page.locator('#declaredParams label').allInnerTexts(), ['Compile', 'Gone (unsupported)']);
    } finally { await page.close(); }
});
