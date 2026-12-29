import * as vscode from 'vscode';
import { RunConfigStore } from './runConfigStore';
import { BuildDeclarations } from './graph';

export { Parameter, RunConfigStore } from './runConfigStore';

/**
 * The "Run Configuration" webview view — a form for parameters and secrets. Members the build
 * declares are listed up front; free-form rows remain for anything else.
 */
export class RunConfigViewProvider implements vscode.WebviewViewProvider {
    private view: vscode.WebviewView | undefined;

    constructor(
        private readonly store: RunConfigStore,
        disposables: vscode.Disposable[],
        private readonly getDeclarations: () => BuildDeclarations,
    ) {
        disposables.push(this.store.onDidChange(() => this.postState()));
    }

    resolveWebviewView(webviewView: vscode.WebviewView): void {
        this.view = webviewView;
        webviewView.webview.options = { enableScripts: true };
        webviewView.webview.html = this.html(webviewView.webview);

        webviewView.webview.onDidReceiveMessage(async (message: any) => {
            switch (message?.type) {
                case 'ready':
                    this.postState();
                    break;
                case 'setParameter':
                    if (message.name) { await this.store.setParameter(String(message.name), String(message.value ?? ''), message.multiple === true); }
                    break;
                case 'removeParameter':
                    await this.store.removeParameter(String(message.name));
                    break;
                case 'setSecret':
                    if (message.name && message.value) { await this.store.setSecret(String(message.name), String(message.value)); }
                    break;
                case 'removeSecret':
                    await this.store.removeSecret(String(message.name));
                    break;
            }
        });
    }

    /** Re-reads what the build declares (called when the graph or schema file changes). */
    refreshDeclarations(): void {
        this.postState();
    }

    private postState(): void {
        void this.view?.webview.postMessage({
            type: 'state',
            parameters: this.store.getParameters(),
            secretNames: this.store.getSecretNames(),
            declared: this.getDeclarations(),
        });
    }

    private html(webview: vscode.Webview): string {
        const nonce = getNonce();
        return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); font-size: var(--vscode-font-size); padding: 0 4px; }
  h4 { margin: 12px 0 4px; text-transform: uppercase; font-size: 11px; opacity: 0.8; letter-spacing: 0.04em; }
  .row { display: flex; gap: 4px; margin-bottom: 4px; align-items: center; }
  input { flex: 1 1 auto; min-width: 0; background: var(--vscode-input-background); color: var(--vscode-input-foreground);
          border: 1px solid var(--vscode-input-border, transparent); padding: 3px 6px; border-radius: 2px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none;
           padding: 3px 8px; border-radius: 2px; cursor: pointer; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.icon { background: transparent; color: var(--vscode-foreground); padding: 3px 6px; }
  .name { flex: 0 0 40%; font-family: var(--vscode-editor-font-family); }
  .checks { flex: 1 1 auto; display: flex; flex-direction: column; }
  .checks label { display: flex; gap: 4px; align-items: center; }
  .hint { opacity: 0.65; font-size: 11px; margin: 2px 0 8px; }
  .secret-val { font-family: var(--vscode-editor-font-family); opacity: 0.6; }
  select { flex: 1 1 auto; min-width: 0; background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground);
           border: 1px solid var(--vscode-dropdown-border, transparent); padding: 3px 6px; border-radius: 2px; }
</style>
</head>
<body>
  <div id="verbosityBlock" hidden>
    <h4>Verbosity</h4>
    <div class="row"><select id="verbosity" aria-label="Verbosity"></select></div>
  </div>

  <h4>Parameters</h4>
  <div class="hint">Passed to local runs as <code>--name value</code>. Empty values are not passed.</div>
  <div id="declaredParams"></div>
  <div id="params"></div>
  <div class="row">
    <input id="pName" class="name" placeholder="name" />
    <input id="pValue" placeholder="value" />
    <button id="pAdd">Add</button>
  </div>

  <h4>Secrets</h4>
  <div class="hint">Stored in the OS keychain (SecretStorage); passed as environment variables. Values are never shown.</div>
  <div id="declaredSecrets"></div>
  <div id="secrets"></div>
  <div class="row">
    <input id="sName" class="name" placeholder="name" />
    <input id="sValue" type="password" placeholder="value" />
    <button id="sAdd">Set</button>
  </div>

<script nonce="${nonce}">
  const vscodeApi = acquireVsCodeApi();
  const el = id => document.getElementById(id);

  const VERBOSITY = 'verbosity';
  const MASK = '••••••••';
  const send = msg => vscodeApi.postMessage(msg);
  const lower = s => s.toLowerCase();
  const create = (tag, props = {}) => Object.assign(document.createElement(tag), props);

  // setParameter with a blank value clears the parameter, so the page never sends "--name ".
  const setParameter = (name, value, multiple = false) => send({ type: 'setParameter', name, value, ...(multiple ? { multiple } : {}) });

  /**
   * Brings a container's rows in line with the items without rebuilding the ones that are already
   * right: rebuilding drops focus and any secret typed but not yet set. A row is rebuilt only when
   * its signature changes; otherwise update() refreshes it in place.
   */
  function reconcile(container, items, { key, signature, build, update }) {
    const existing = new Map([...container.children].map(row => [row.dataset.key, row]));
    const wanted = items.map(item => {
      let row = existing.get(key(item));
      if (!row || row.dataset.signature !== signature(item)) {
        row = build(item);
        row.dataset.key = key(item);
        row.dataset.signature = signature(item);
      } else {
        update(row, item);
      }
      return row;
    });
    for (const row of existing.values()) { if (!wanted.includes(row)) { row.remove(); } }
    wanted.forEach((row, index) => {
      if (container.children[index] !== row) { container.insertBefore(row, container.children[index] ?? null); }
    });
  }

  // Fills a drop-down. A stored value the build no longer lists stays visible, marked unsupported,
  // because it is still passed to the build until the user changes it.
  function fillSelect(select, values, current) {
    // Names are case-insensitive, so a stored "quiet" is the listed "Quiet", not unsupported.
    const match = values.find(v => lower(v) === lower(current));
    if (match !== undefined) { current = match; }
    const options = ['', ...values];
    if (current !== '' && match === undefined) { options.push(current); }
    const signature = JSON.stringify(options);
    if (select.dataset.options !== signature) {
      select.dataset.options = signature;
      select.replaceChildren(...options.map(v => create('option', {
        value: v,
        textContent: v === '' ? '(default)' : values.includes(v) ? v : v + ' (unsupported)',
      })));
    }
    select.value = current;
  }

  // An array parameter with a known value set: several values can be ticked.
  const isChoiceList = d => d.multiple && d.values && d.values.length > 0;
  const checkedValues = box => [...box.querySelectorAll('input:checked')].map(c => c.value);

  // One checkbox per allowed value, plus any stored value the build no longer lists (marked unsupported).
  function fillChecks(box, values, current) {
    const chosen = current.split(/\\s+/).filter(v => v !== '');
    const listed = new Set(values.map(lower));
    const options = [...values, ...chosen.filter(v => !listed.has(lower(v)))];
    const signature = JSON.stringify(options);
    if (box.dataset.options !== signature) {
      box.dataset.options = signature;
      box.replaceChildren(...options.map(v => {
        const label = create('label');
        label.append(create('input', { type: 'checkbox', value: v }), values.includes(v) ? v : v + ' (unsupported)');
        return label;
      }));
    }
    for (const input of box.querySelectorAll('input')) {
      input.checked = chosen.some(v => lower(v) === lower(input.value));
    }
  }

  const labelled = (name, props = {}) => create('span', { className: 'name', textContent: name, ...props });

  // The masked value and its remove button, shared by declared and free-form secret rows.
  function appendMaskedSecret(row, name) {
    const masked = create('span', { className: 'secret-val', textContent: MASK });
    masked.style.flex = '1 1 auto';
    const remove = create('button', { className: 'icon', textContent: '✕', title: 'Remove ' + name });
    remove.setAttribute('aria-label', 'Remove ' + name);
    remove.addEventListener('click', () => send({ type: 'removeSecret', name }));
    row.append(masked, remove);
  }

  function renderVerbosity(levels, stored) {
    el('verbosityBlock').hidden = levels.length === 0;
    if (levels.length > 0) {
      const select = el('verbosity');
      fillSelect(select, levels, stored.get(VERBOSITY) ?? '');
      select.onchange = () => setParameter(VERBOSITY, select.value);
    }
  }

  function renderDeclaredParameters(declaredParameters, stored) {
    reconcile(el('declaredParams'), declaredParameters, {
      key: d => lower(d.name),
      signature: d => [d.name, d.description ?? '', d.multiple ?? false, JSON.stringify(d.values ?? [])].join('|'),
      build: d => {
        const row = create('div', { className: 'row' });
        const control = isChoiceList(d) ? create('div', { className: 'checks' }) : d.values && d.values.length > 0 ? create('select') : create('input');
        if (control.tagName === 'DIV') {
          control.setAttribute('role', 'group');
          control.addEventListener('change', () => setParameter(d.name, checkedValues(control).join(' '), true));
        } else {
          control.addEventListener('change', () => setParameter(d.name, control.value));
        }
        control.setAttribute('aria-label', d.name);
        row.append(labelled(d.name, d.description ? { title: d.description } : {}), control);
        return row;
      },
      update: () => {},
    });
    // Values follow the stored state on every message, but never while the user is typing in the control.
    for (const d of declaredParameters) {
      const control = [...el('declaredParams').children].find(r => r.dataset.key === lower(d.name)).lastElementChild;
      const current = stored.get(lower(d.name)) ?? '';
      if (control.tagName === 'DIV') { fillChecks(control, d.values, current); }
      else if (control.tagName === 'SELECT') { fillSelect(control, d.values, current); }
      else if (document.activeElement !== control) { control.value = current; }
    }
  }

  // Stored parameters the build does not declare (verbosity has its own control).
  function renderFreeFormParameters(parameters, declaredNames, hasVerbosity) {
    const freeForm = parameters.filter(p => !declaredNames.has(lower(p.name)) && !(hasVerbosity && lower(p.name) === VERBOSITY));
    reconcile(el('params'), freeForm, {
      key: p => lower(p.name),
      signature: p => p.name,
      build: p => {
        const row = create('div', { className: 'row' });
        const value = create('input');
        value.setAttribute('aria-label', p.name);
        value.addEventListener('change', () => setParameter(p.name, value.value, p.multiple === true));
        const remove = create('button', { className: 'icon', textContent: '✕', title: 'Remove ' + p.name });
        remove.setAttribute('aria-label', 'Remove ' + p.name);
        remove.addEventListener('click', () => send({ type: 'removeParameter', name: p.name }));
        row.append(labelled(p.name), value, remove);
        return row;
      },
      update: (row, p) => {
        const value = row.querySelector('input');
        if (document.activeElement !== value) { value.value = p.value; }
      },
    });
    for (const p of freeForm) {
      const row = [...el('params').children].find(r => r.dataset.key === lower(p.name));
      const value = row.querySelector('input');
      if (document.activeElement !== value) { value.value = p.value; }
    }
  }

  // Declared secrets read "not set" until a value is stored; values never reach this page.
  function renderDeclaredSecrets(declaredSecrets, secretNames) {
    const storedNameOf = d => secretNames.find(n => lower(n) === lower(d.name));
    reconcile(el('declaredSecrets'), declaredSecrets, {
      key: d => lower(d.name),
      signature: d => [d.name, d.description ?? '', storedNameOf(d) ?? ''].join('|'),
      build: d => {
        const row = create('div', { className: 'row' });
        row.append(labelled(d.name, d.description ? { title: d.description } : {}));
        const storedName = storedNameOf(d);
        if (storedName !== undefined) {
          appendMaskedSecret(row, storedName);
        } else {
          const input = create('input', { type: 'password', placeholder: 'not set' });
          input.setAttribute('aria-label', d.name);
          const set = create('button', { textContent: 'Set' });
          set.addEventListener('click', () => { if (input.value) { send({ type: 'setSecret', name: d.name, value: input.value }); } });
          row.append(input, set);
        }
        return row;
      },
      update: () => {},
    });
  }

  function renderFreeFormSecrets(secretNames, declaredSecretNames) {
    reconcile(el('secrets'), secretNames.filter(n => !declaredSecretNames.has(lower(n))), {
      key: name => lower(name),
      signature: name => name,
      build: name => {
        const row = create('div', { className: 'row' });
        row.append(labelled(name));
        appendMaskedSecret(row, name);
        return row;
      },
      update: () => {},
    });
  }

  function render(state) {
    const declared = state.declared || { parameters: [], verbosityLevels: [] };
    const stored = new Map(state.parameters.map(p => [lower(p.name), p.value]));
    const declaredParameters = declared.parameters.filter(p => !p.secret);
    const declaredSecrets = declared.parameters.filter(p => p.secret);
    // Only plain declarations own a row; a stored plain parameter named like a declared secret
    // stays visible as free-form, since it is still passed as --name value in plaintext.
    const declaredNames = new Set(declaredParameters.map(p => lower(p.name)));
    const declaredSecretNames = new Set(declaredSecrets.map(p => lower(p.name)));
    const hasVerbosity = declared.verbosityLevels.length > 0;

    renderVerbosity(declared.verbosityLevels, stored);
    renderDeclaredParameters(declaredParameters, stored);
    renderFreeFormParameters(state.parameters, declaredNames, hasVerbosity);
    renderDeclaredSecrets(declaredSecrets, state.secretNames);
    renderFreeFormSecrets(state.secretNames, declaredSecretNames);
  }

  el('pAdd').addEventListener('click', () => {
    const name = el('pName').value.trim();
    if (!name) { return; }
    setParameter(name, el('pValue').value);
    el('pName').value = ''; el('pValue').value = '';
  });
  el('sAdd').addEventListener('click', () => {
    const name = el('sName').value.trim();
    const value = el('sValue').value;
    if (!name || !value) { return; }
    send({ type: 'setSecret', name, value });
    el('sName').value = ''; el('sValue').value = '';
  });

  window.addEventListener('message', e => { if (e.data?.type === 'state') { render(e.data); } });
  vscodeApi.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
    }
}

function getNonce(): string {
    let text = '';
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return text;
}
