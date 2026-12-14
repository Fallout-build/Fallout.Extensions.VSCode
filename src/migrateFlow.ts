/**
 * The decision flow of `Fallout: Migrate from NUKE…`, free of `vscode` so it can be unit-tested.
 * `src/migrate.ts` supplies the real host (messages, processes, terminals).
 */

export interface MigrateHost {
    pickRoot(): Promise<string | undefined>;
    resolveTool(): Promise<string | undefined>;
    /** Offers to install the migration tool; true when the user agreed. Handles any "open guide" choice itself. */
    offerInstall(): Promise<boolean>;
    /** Installs the tool and returns the exit code. */
    install(): PromiseLike<number>;
    /** Runs `--dry-run` against `root` and returns the exit code. */
    preview(tool: string, root: string): Promise<number>;
    /** True when the user chose to migrate after seeing the preview. */
    confirmMigrate(root: string): Promise<boolean>;
    /** Starts the real run; `onExit` must fire once when it ends. */
    startMigration(tool: string, root: string, onExit: () => void): void;
    showLog(): void;
    info(message: string): void;
    error(message: string): void;
}

/**
 * Builds the migrate command. The returned function is re-entrancy guarded for the whole run,
 * including the real migration in its terminal, not just the setup before it.
 */
export function createMigrator(host: MigrateHost, tool: string, packageId: string): (onFinished: () => void) => Promise<void> {
    let busy = false;
    return async onFinished => {
        if (busy) {
            host.info('Fallout: a migration is already in progress.');
            return;
        }
        busy = true;
        let handedOff = false;
        try {
            const root = await host.pickRoot();
            if (!root) {
                return;
            }

            let exe = await host.resolveTool();
            if (!exe) {
                if (!(await host.offerInstall())) {
                    return;
                }
                const code = await host.install();
                exe = code === 0 ? await host.resolveTool() : undefined;
                if (!exe) {
                    host.showLog();
                    host.error(code === 0
                        ? `Fallout: ${packageId} installed but ${tool} was not found. Restart VS Code and try again.`
                        : `Fallout: installing ${packageId} failed. See the "Fallout Migrate" output.`);
                    return;
                }
            }

            if ((await host.preview(exe, root)) !== 0) {
                host.error('Fallout: the migration preview failed. See the "Fallout Migrate" output.');
                return;
            }
            if (!(await host.confirmMigrate(root))) {
                return;
            }

            // The terminal outlives this function, so `busy` is released by the run ending, not by returning.
            host.startMigration(exe, root, () => {
                busy = false;
                onFinished();
            });
            handedOff = true;
        } finally {
            if (!handedOff) {
                busy = false;
            }
        }
    };
}

export interface PromptState {
    get(): string[];
    update(value: string[]): PromiseLike<void>;
}

/** One-time prompt per NUKE repository, whatever the answer (closing the toast counts as "not now"). */
export async function promptOnce(
    roots: string[],
    state: PromptState,
    ask: () => PromiseLike<boolean>,
    migrate: () => Promise<void>,
): Promise<void> {
    const prompted = state.get();
    const fresh = roots.filter(r => !prompted.includes(r));
    if (fresh.length === 0) {
        return;
    }
    await state.update([...prompted, ...fresh]);
    if (await ask()) {
        await migrate();
    }
}
