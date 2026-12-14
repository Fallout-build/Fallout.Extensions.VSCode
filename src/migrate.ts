import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { findNukeRoots } from './nuke';
import { MigrateHost, createMigrator, promptOnce } from './migrateFlow';

const TOOL = 'fallout-migrate';
const PACKAGE = 'Fallout.Migrate';
const PROMPTED_KEY = 'fallout.migratePrompted';
const MIGRATION_GUIDE = 'https://github.com/Fallout-build/Fallout/blob/main/docs/Migration/from-nuke.md';

let output: vscode.OutputChannel | undefined;

const channel = (): vscode.OutputChannel => (output ??= vscode.window.createOutputChannel('Fallout Migrate'));

/** True when any workspace folder holds an unmigrated NUKE build. */
export function hasNukeRepo(): boolean {
    return allNukeRoots().length > 0;
}

function allNukeRoots(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).flatMap(f => findNukeRoots(f.uri.fsPath));
}

/** Absolute path first: a fresh global install is not on the PATH of an already-running VS Code. */
function toolPathOnDisk(): string | undefined {
    const home = process.env.DOTNET_CLI_HOME ?? os.homedir();
    const exe = path.join(home, '.dotnet', 'tools', process.platform === 'win32' ? `${TOOL}.exe` : TOOL);
    return fs.existsSync(exe) ? exe : undefined;
}

function run(command: string, args: string[], cwd?: string): Promise<number> {
    return new Promise(resolve => {
        const log = channel();
        log.appendLine(`> ${command} ${args.join(' ')}`);
        const child = spawn(command, args, { windowsHide: true, cwd });
        child.stdout.on('data', d => log.append(String(d)));
        child.stderr.on('data', d => log.append(String(d)));
        child.on('error', e => {
            log.appendLine(`error: ${e.message}`);
            resolve(-1);
        });
        child.on('close', code => resolve(code ?? -1));
    });
}

function openGuide(): void {
    void vscode.env.openExternal(vscode.Uri.parse(MIGRATION_GUIDE));
}

/** Cleanups of terminals still being watched; run on deactivate so no poll timer outlives the extension. */
const watching = new Set<() => void>();

export function disposeMigrations(): void {
    for (const cleanup of [...watching]) {
        cleanup();
    }
}

/**
 * Runs the migrator in a fresh terminal: no shell, so no quoting problems, and no stray input into an
 * earlier "Continue?" prompt. `onFinished` fires once when the migrator exits. The terminal stays open
 * after the process ends (it keeps the summary readable), so the close event alone is not enough:
 * `exitStatus` is polled too, and whichever comes first wins.
 */
export function openMigrationTerminal(tool: string, args: string[], cwd: string, onFinished: () => void): vscode.Terminal {
    const terminal = vscode.window.createTerminal({ name: 'Fallout Migrate', shellPath: tool, shellArgs: args, cwd });
    const closed = vscode.window.onDidCloseTerminal(t => t === terminal && finish());
    const poll = setInterval(() => terminal.exitStatus !== undefined && finish(), 500);
    const cleanup = (): void => {
        closed.dispose();
        clearInterval(poll);
        watching.delete(cleanup);
    };
    let done = false;
    function finish(): void {
        if (done) {
            return;
        }
        done = true;
        cleanup();
        onFinished();
    }
    watching.add(cleanup);
    terminal.show();
    return terminal;
}

const host: MigrateHost = {
    async pickRoot() {
        const roots = allNukeRoots();
        if (roots.length === 0) {
            void vscode.window.showInformationMessage('Fallout: no NUKE build found in this workspace.');
            return undefined;
        }
        if (roots.length === 1) {
            return roots[0];
        }
        return vscode.window.showQuickPick(roots, { placeHolder: 'Which NUKE build do you want to migrate?' });
    },
    async resolveTool() {
        const onDisk = toolPathOnDisk();
        if (onDisk) {
            return onDisk;
        }
        // Maybe on PATH somewhere else (custom tool path): ENOENT means it is not.
        return (await run(TOOL, ['--help'])) === -1 ? undefined : TOOL;
    },
    async offerInstall() {
        const choice = await vscode.window.showInformationMessage(
            `Fallout: the migration tool (${TOOL}) is not installed.`, 'Install and preview', 'Open guide');
        if (choice === 'Open guide') {
            openGuide();
        }
        return choice === 'Install and preview';
    },
    // `update` installs when absent and upgrades when present, so it never fails on "already installed".
    install: () => vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Installing ${PACKAGE}…` },
        () => run('dotnet', ['tool', 'update', '-g', PACKAGE])),
    async preview(tool, root) {
        channel().clear();
        channel().show(true);
        return vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Previewing the NUKE migration…' },
            () => run(tool, ['--dry-run', root], root));
    },
    async confirmMigrate(root) {
        const choice = await vscode.window.showInformationMessage(
            `Fallout: preview done, nothing changed (see the "Fallout Migrate" output). Migrate ${root}?`,
            'Migrate', 'Cancel');
        return choice === 'Migrate';
    },
    startMigration: (tool, root, onExit) => void openMigrationTerminal(tool, [root], root, onExit),
    showLog: () => channel().show(true),
    info: message => void vscode.window.showInformationMessage(message),
    error: message => void vscode.window.showErrorMessage(message),
};

const migrator = createMigrator(host, TOOL, PACKAGE);

/**
 * `Fallout: Migrate from NUKE…`: install the tool if needed, run `--dry-run` and wait for it,
 * and only then offer the real run. The preview is mandatory and always first. The real run goes
 * in a fresh terminal because the tool asks "Continue?" itself.
 */
export function migrateFromNuke(onFinished: () => void): Promise<void> {
    return migrator(onFinished);
}

/** One-time prompt per NUKE repository, whatever the answer. */
export function promptIfNukeRepo(context: vscode.ExtensionContext, onFinished: () => void): Promise<void> {
    return promptOnce(
        allNukeRoots(),
        {
            get: () => context.workspaceState.get<string[]>(PROMPTED_KEY, []),
            update: value => context.workspaceState.update(PROMPTED_KEY, value),
        },
        async () => (await vscode.window.showInformationMessage(
            'This looks like a NUKE build. Migrate it to Fallout?', 'Migrate…', 'Not now')) === 'Migrate…',
        () => migrateFromNuke(onFinished),
    );
}
