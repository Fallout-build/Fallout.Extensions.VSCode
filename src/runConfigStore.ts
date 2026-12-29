// Run-configuration persistence: no `vscode` import, so it runs under plain Node (unit tests).
/** A build parameter passed to a local run as `--name value`. */
export interface Parameter {
    name: string;
    /** For an array parameter, the elements joined by single spaces. */
    value: string;
    /** An array parameter: passed as `--name a b`, one argument per element, not one quoted string. */
    multiple?: boolean;
}

/** The slice of `vscode.Memento` the store needs. */
export interface StateStore {
    get<T>(key: string, defaultValue: T): T;
    update(key: string, value: unknown): PromiseLike<void>;
}

/** The slice of `vscode.SecretStorage` the store needs. */
export interface SecretStore {
    store(key: string, value: string): PromiseLike<void>;
    get(key: string): PromiseLike<string | undefined>;
    delete(key: string): PromiseLike<void>;
}

/** The slice of `vscode.ExtensionContext` the store needs, so it runs without VS Code. */
export interface RunConfigContext {
    workspaceState: StateStore;
    secrets: SecretStore;
}

const PARAMS_KEY = 'fallout.parameters';
const SECRET_NAMES_KEY = 'fallout.secretNames';
const SECRET_PREFIX = 'fallout.secret.';

/**
 * Persists the local run configuration: parameters live in workspace state (plain,
 * per-workspace); secret *values* live in VS Code's SecretStorage (OS keychain-backed)
 * and are never rendered into the webview — only their names are. Parameters become
 * CLI args (`--name value`); secrets become environment variables so they don't leak
 * into shell history or the process list.
 */
export class RunConfigStore {
    private readonly listeners = new Set<() => void>();

    /** Subscribes to changes; the returned handle is structurally a `vscode.Disposable`. */
    readonly onDidChange = (listener: () => void): { dispose(): void } => {
        this.listeners.add(listener);
        return { dispose: () => { this.listeners.delete(listener); } };
    };

    constructor(private readonly context: RunConfigContext) {}

    private fire(): void {
        for (const listener of [...this.listeners]) {
            listener();
        }
    }

    getParameters(): Parameter[] {
        return this.context.workspaceState.get<Parameter[]>(PARAMS_KEY, []);
    }

    /** Names compare ignoring case, like the framework's argument parser. A blank value clears the parameter. */
    async setParameter(name: string, value: string, multiple = false): Promise<void> {
        const key = name.trim().toLowerCase();
        const trimmed = value.trim();
        const params = this.getParameters().filter(p => p.name.toLowerCase() !== key);
        if (trimmed !== '') { params.push({ name: name.trim(), value: trimmed, ...(multiple ? { multiple: true } : {}) }); }
        params.sort((a, b) => a.name.localeCompare(b.name));
        await this.context.workspaceState.update(PARAMS_KEY, params);
        this.fire();
    }

    async removeParameter(name: string): Promise<void> {
        const key = name.trim().toLowerCase();
        await this.context.workspaceState.update(PARAMS_KEY, this.getParameters().filter(p => p.name.toLowerCase() !== key));
        this.fire();
    }

    getSecretNames(): string[] {
        return this.context.workspaceState.get<string[]>(SECRET_NAMES_KEY, []);
    }

    /**
     * Names compare ignoring case, so setting `nugetapikey` replaces a stored `NuGetApiKey` instead of
     * leaving the old value in use. A plain parameter of the same name is dropped: `--name` on the
     * command line would win over the environment variable and expose the value in plaintext.
     */
    async setSecret(name: string, value: string): Promise<void> {
        const key = name.toLowerCase();
        const names = this.getSecretNames();
        const stored = names.find(n => n.toLowerCase() === key) ?? name;
        await this.context.secrets.store(SECRET_PREFIX + stored, value);
        if (!names.includes(stored)) {
            await this.context.workspaceState.update(SECRET_NAMES_KEY, [...names, stored].sort());
        }
        await this.context.workspaceState.update(PARAMS_KEY, this.getParameters().filter(p => p.name.toLowerCase() !== key));
        this.fire();
    }

    async removeSecret(name: string): Promise<void> {
        await this.context.secrets.delete(SECRET_PREFIX + name);
        await this.context.workspaceState.update(SECRET_NAMES_KEY, this.getSecretNames().filter(n => n !== name));
        this.fire();
    }

    /** Parameters rendered as a CLI argument string, e.g. `--configuration Release`. */
    buildArgs(): string {
        return this.getParameters()
            .filter(p => p.value.trim() !== '')
            .map(p => `--${p.name} ${p.multiple ? p.value.split(/\s+/).map(quoteArg).join(' ') : quoteArg(p.value)}`)
            .join(' ');
    }

    /** Resolves all stored secrets into an environment map for a local run. */
    async buildEnv(): Promise<Record<string, string>> {
        const env: Record<string, string> = {};
        for (const name of this.getSecretNames()) {
            const value = await this.context.secrets.get(SECRET_PREFIX + name);
            if (value !== undefined) {
                env[name] = value;
            }
        }
        return env;
    }
}

export function quoteArg(value: string): string {
    return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}
