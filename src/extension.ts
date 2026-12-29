import * as vscode from 'vscode';
import { BuildGraph, GraphSource, RELATIONS, Relation, Target, TargetStatus, checkCompatibility, findGraphFile, hasRelations, loadGraph, loadGraphKeeping, relatedTargets, sortTargets, statusOf } from './model';
import { GraphPanel } from './graphPanel';
import { goToTarget } from './goToTarget';
import { disposeMigrations, hasNukeRepo, migrateFromNuke, promptIfNukeRepo } from './migrate';
import { RunConfigStore, RunConfigViewProvider } from './runConfig';

const RELATION_LABELS: Record<Relation, string> = {
    dependsOn: 'depends on',
    after: 'runs after',
    triggeredBy: 'triggered by',
    triggers: 'triggers',
};

const RELATION_ICONS: Record<Relation, string> = {
    dependsOn: 'arrow-right',
    after: 'list-ordered',
    triggeredBy: 'arrow-left',
    triggers: 'zap',
};

const STATUS_ICONS: Record<TargetStatus, { icon: string; color?: string }> = {
    queued: { icon: 'clock', color: 'testing.iconQueued' },
    running: { icon: 'sync~spin' },
    succeeded: { icon: 'pass', color: 'testing.iconPassed' },
    failed: { icon: 'error', color: 'testing.iconFailed' },
    skipped: { icon: 'debug-step-over', color: 'testing.iconSkipped' },
};

/** Icon for a row: arrows for relation children, the run state when a target has one, else the default/listed look. */
function iconFor(target: Target, relation: Relation | undefined, status: TargetStatus | undefined): vscode.ThemeIcon {
    if (relation) {
        return new vscode.ThemeIcon(RELATION_ICONS[relation]);
    }
    if (status) {
        const { icon, color } = STATUS_ICONS[status];
        return new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
    }
    return new vscode.ThemeIcon(
        target.default ? 'rocket' : target.listed ? 'circle-large-outline' : 'circle-slash',
        target.listed ? undefined : new vscode.ThemeColor('disabledForeground'));
}

class TargetItem extends vscode.TreeItem {
    constructor(
        public readonly target: Target,
        relation: Relation | undefined,
        hasChildren: boolean,
    ) {
        super(
            target.name,
            hasChildren ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
        );
        this.contextValue = 'falloutTarget';
        // Child rows are relations, not targets in their own right, so only root rows show a run state.
        const status = relation ? undefined : statusOf(target);
        this.description = relation
            ? RELATION_LABELS[relation]
            : [status, target.default ? 'default' : undefined, target.description ?? undefined]
                .filter(Boolean)
                .join(' — ');
        this.iconPath = iconFor(target, relation, status);
        const lines = [
            `**${target.name}**${target.default ? ' _(default target)_' : ''}${target.listed ? '' : ' _(unlisted)_'}`,
            target.description ?? undefined,
            status ? `status: ${status}` : undefined,
            ...RELATIONS
                .filter(r => target[r].length > 0)
                .map(r => `${RELATION_LABELS[r]}: ${target[r].join(', ')}`),
        ];
        this.tooltip = new vscode.MarkdownString(lines.filter(Boolean).join('\n\n'));
    }
}

class FalloutTargetsProvider implements vscode.TreeDataProvider<TargetItem> {
    constructor(private readonly extensionVersion: string) {}

    private onDidChangeEmitter = new vscode.EventEmitter<TargetItem | undefined | void>();
    readonly onDidChangeTreeData = this.onDidChangeEmitter.event;

    private byName = new Map<string, Target>();
    source: GraphSource | undefined;
    graph: BuildGraph | undefined;

    refresh(): void {
        this.onDidChangeEmitter.fire();
    }

    getTreeItem(element: TargetItem): vscode.TreeItem {
        return element;
    }

    getChildren(element?: TargetItem): vscode.ProviderResult<TargetItem[]> {
        if (!element) {
            return this.loadRoots();
        }
        // Children: one entry per related target, recursively expandable.
        return relatedTargets(element.target, this.byName)
            .map(({ relation, target }) => new TargetItem(target, relation, hasRelations(target)));
    }

    private loadRoots(): TargetItem[] {
        this.source = findGraphFile();
        if (!this.source) {
            this.byName.clear();
            this.graph = undefined;
            return []; // empty view -> viewsWelcome content kicks in
        }
        try {
            // Mid-write reads are expected while a build runs; keep showing the last good graph.
            this.graph = loadGraphKeeping(this.source, this.graph);
        } catch (e) {
            void vscode.window.showWarningMessage(`Fallout: could not parse ${this.source.file}: ${e}`);
            return [];
        }
        checkCompatibility(this.graph, this.extensionVersion);
        this.byName = new Map(this.graph.targets.map(t => [t.name, t]));
        return sortTargets(this.graph.targets).map(t => new TargetItem(t, undefined, hasRelations(t)));
    }
}

/**
 * Placeholder for the Deployment view. The continuous-delivery graph (channels →
 * environments → targets, ADR-0009) is not emitted by the framework yet, so this
 * returns nothing and the view shows its welcome content. It becomes real once the
 * build writes a deployment-graph.json.
 */
class DeploymentProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
    getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
        return element;
    }
    getChildren(): vscode.ProviderResult<vscode.TreeItem[]> {
        return [];
    }
}

function runInTerminal(root: string, args: string, env?: Record<string, string>): void {
    const hasEnv = env !== undefined && Object.keys(env).length > 0;
    let terminal = vscode.window.terminals.find(t => t.name === 'Fallout');
    if (hasEnv) {
        // Terminal env is fixed at creation; recreate so the current secrets apply.
        terminal?.dispose();
        terminal = vscode.window.createTerminal({ name: 'Fallout', cwd: root, env });
    } else {
        terminal ??= vscode.window.createTerminal({ name: 'Fallout', cwd: root });
    }
    terminal.show();
    terminal.sendText(process.platform === 'win32' ? `./build.ps1 ${args}` : `./build.sh ${args}`);
}

export function activate(context: vscode.ExtensionContext): void {
    const extensionVersion: string = context.extension.packageJSON.version;
    const provider = new FalloutTargetsProvider(extensionVersion);
    const runConfig = new RunConfigStore(context);

    const workspaceRoot = () => provider.source?.root ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    // Silent run (▶): apply saved parameters as args and secrets as env.
    const runTarget = async (name: string): Promise<void> => {
        const root = workspaceRoot();
        if (!root) { return; }
        const args = [name, runConfig.buildArgs()].filter(Boolean).join(' ');
        runInTerminal(root, args, await runConfig.buildEnv());
    };

    // Prompt run: prefill with target + saved args, let the user tweak before running.
    const runTargetWithParameters = async (name: string): Promise<void> => {
        const root = workspaceRoot();
        if (!root) { return; }
        const edited = await vscode.window.showInputBox({
            title: `Run ${name}`,
            prompt: 'Arguments passed to the Fallout build (secrets are still applied as environment variables)',
            value: [name, runConfig.buildArgs()].filter(Boolean).join(' '),
        });
        if (edited === undefined) { return; } // cancelled
        runInTerminal(root, edited, await runConfig.buildEnv());
    };

    const refreshAll = () => {
        provider.refresh();
        const source = findGraphFile();
        if (source) {
            try {
                GraphPanel.refresh(loadGraph(source));
            } catch {
                // transient: the build may be mid-write; the next watcher event re-reads it
            }
        }
    };

    const watcher = vscode.workspace.createFileSystemWatcher('**/build-graph.json');
    watcher.onDidChange(refreshAll);
    watcher.onDidCreate(refreshAll);
    watcher.onDidDelete(() => provider.refresh());

    context.subscriptions.push(
        // Same provider instance backs both the Fallout-container Build view and the
        // mirrored Explorer dock — one graph, two homes; refresh() updates both.
        vscode.window.registerTreeDataProvider('fallout.build', provider),
        vscode.window.registerTreeDataProvider('fallout.buildExplorer', provider),
        vscode.window.registerTreeDataProvider('fallout.deployment', new DeploymentProvider()),
        vscode.window.registerWebviewViewProvider('fallout.runConfig', new RunConfigViewProvider(runConfig, context.subscriptions)),
        watcher,
        vscode.commands.registerCommand('fallout.refreshTargets', refreshAll),
        vscode.commands.registerCommand('fallout.runTarget', (item?: TargetItem) => {
            if (item?.target) {
                void runTarget(item.target.name);
            }
        }),
        vscode.commands.registerCommand('fallout.runTargetWithParameters', (item?: TargetItem) => {
            if (item?.target) {
                void runTargetWithParameters(item.target.name);
            }
        }),
        vscode.commands.registerCommand('fallout.goToTarget', (item?: TargetItem) => {
            if (item?.target) {
                void goToTarget(item.target);
            }
        }),
        vscode.commands.registerCommand('fallout.showGraph', () => {
            const source = findGraphFile();
            if (!source) {
                void vscode.window.showInformationMessage('Fallout: no build-graph.json found. Run the build once (e.g. ./build.ps1 --help) first.');
                return;
            }
            try {
                provider.source ??= source;
                const graph = loadGraph(source);
                checkCompatibility(graph, extensionVersion);
                GraphPanel.createOrShow(context.extensionUri, graph, name => void runTarget(name));
            } catch (e) {
                void vscode.window.showWarningMessage(`Fallout: could not parse ${source.file}: ${e}`);
            }
        }),
        vscode.commands.registerCommand('fallout.planTarget', () => {
            const root = workspaceRoot();
            if (root) {
                runInTerminal(root, '--plan');
            }
        }),
    );

    // Drives the "migrate from NUKE" welcome content in the empty Build views.
    const updateNukeContext = () => void vscode.commands.executeCommand('setContext', 'fallout.nukeRepo', hasNukeRepo());
    const afterMigration = () => { updateNukeContext(); provider.refresh(); };
    updateNukeContext();

    // The detection walk is synchronous, so a burst of watcher events (a rename touches both dirs) is
    // coalesced into one run.
    let pending: NodeJS.Timeout | undefined;
    const afterMigrationSoon = () => {
        clearTimeout(pending);
        pending = setTimeout(afterMigration, 250);
    };

    // The migrator renames .nuke/ to .fallout/. The terminal closing is the primary signal; the watchers
    // also catch a rename done outside the extension.
    const falloutDirWatcher = vscode.workspace.createFileSystemWatcher('**/.fallout');
    falloutDirWatcher.onDidCreate(afterMigrationSoon);
    falloutDirWatcher.onDidDelete(afterMigrationSoon);
    const nukeDirWatcher = vscode.workspace.createFileSystemWatcher('**/.nuke');
    nukeDirWatcher.onDidCreate(afterMigrationSoon);
    nukeDirWatcher.onDidDelete(afterMigrationSoon);

    context.subscriptions.push(
        falloutDirWatcher,
        nukeDirWatcher,
        { dispose: () => clearTimeout(pending) },
        // A folder added later gets the same welcome content and one-time prompt as one open at startup.
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            updateNukeContext();
            void promptIfNukeRepo(context, afterMigration);
        }),
        vscode.commands.registerCommand('fallout.migrateFromNuke', () => migrateFromNuke(afterMigration)),
    );

    void promptIfNukeRepo(context, afterMigration);
}

export function deactivate(): void {
    disposeMigrations();
}
