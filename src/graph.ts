// Pure build-graph logic: no `vscode` import, so it runs under plain Node (unit tests).
import * as path from 'path';
import * as fs from 'fs';

/** How one target relates to another in the build graph. */
export type Relation = 'dependsOn' | 'after' | 'triggeredBy' | 'triggers';

/** Every relation, in the order the tree shows them as children. */
export const RELATIONS: readonly Relation[] = ['dependsOn', 'after', 'triggeredBy', 'triggers'];

/** Run states the framework emits in a target's `status`. */
export const TARGET_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'skipped'] as const;
export type TargetStatus = typeof TARGET_STATUSES[number];

/** A single build target, as emitted into build-graph.json. */
export interface Target {
    name: string;
    /** Emitted as `null` (not omitted) when a target has no description. */
    description?: string | null;
    default: boolean;
    listed: boolean;
    /** Declaring C# type (class or interface) — disambiguates go-to-definition. */
    declaredIn?: string;
    dependsOn: string[];
    after: string[];
    triggeredBy: string[];
    triggers: string[];
    /**
     * Run state, rewritten on every transition. `null` for a target with no run information, absent
     * from a plan-only snapshot or an older framework. Typed as `string` because a newer framework
     * may add values; read it through {@link statusOf}.
     */
    status?: string | null;
}

/** Parsed contents of build-graph.json. */
export interface BuildGraph {
    version: number;
    falloutVersion?: string;
    targets: Target[];
}

/** Where the graph was found: the workspace root plus the absolute file path. */
export interface GraphSource {
    root: string;
    file: string;
}

/** Schema version of build-graph.json this extension understands. */
export const SUPPORTED_SCHEMA_VERSION = 1;

/**
 * Versioning contract: the extension's major.minor track the Fallout framework
 * release line (e.g. 10.5.x against Fallout 10.5); the patch moves independently.
 * The schema `version` is the hard gate; the major.minor comparison is a soft warning
 * raised only when the workspace's Fallout is newer than the extension's line.
 * Returns the warning to show, or undefined when the graph lines up.
 */
export function compatibilityMessage(graph: BuildGraph, extensionVersion: string): string | undefined {
    if (graph.version !== SUPPORTED_SCHEMA_VERSION) {
        return `Fallout: build-graph.json uses schema v${graph.version}, but this extension understands v${SUPPORTED_SCHEMA_VERSION}. ` +
            'Update the extension or the Fallout package — the view may be incomplete.';
    }
    if (graph.falloutVersion) {
        const [exMajor, exMinor] = extensionVersion.split('.').map(Number);
        const [fwMajor, fwMinor] = graph.falloutVersion.split('-')[0].split('.').map(Number);
        // Warn only when the workspace's Fallout is newer than the extension's line.
        // Older lines (e.g. 10.4) stay supported down to the graph's first release.
        const workspaceNewer = fwMajor > exMajor || (fwMajor === exMajor && fwMinor > exMinor);
        if (workspaceNewer) {
            return `Fallout: this workspace builds with Fallout ${graph.falloutVersion}, but the extension is versioned ${extensionVersion} ` +
                `(coupled to Fallout ${exMajor}.${exMinor}). Update the extension — things may not line up.`;
        }
    }
    return undefined;
}

const GRAPH_LOCATIONS = ['.fallout/temp/build-graph.json', '.nuke/temp/build-graph.json'];

/** Probes each root for a graph file: `.fallout/temp` first, then legacy `.nuke/temp`. */
export function locateGraphFile(roots: readonly string[]): GraphSource | undefined {
    for (const root of roots) {
        for (const rel of GRAPH_LOCATIONS) {
            const file = path.join(root, ...rel.split('/'));
            if (fs.existsSync(file)) {
                return { root, file };
            }
        }
    }
    return undefined;
}

export function loadGraph(source: GraphSource): BuildGraph {
    return JSON.parse(fs.readFileSync(source.file, 'utf8'));
}

/**
 * Like {@link loadGraph}, but a file that fails to parse falls back to `previous` when there is one.
 * The framework rewrites the file in place on every target transition, so a read can land on an
 * empty or half-written file; the next change event reads the finished one. Throws only when there
 * is nothing earlier to fall back to.
 */
export function loadGraphKeeping(source: GraphSource, previous: BuildGraph | undefined): BuildGraph {
    try {
        return loadGraph(source);
    } catch (e) {
        if (previous) {
            return previous;
        }
        throw e;
    }
}

/**
 * How each status looks in the graph: Mermaid class, colour and a glyph. The glyph is prefixed to the node
 * label so a status never rests on colour alone. The page legend is built from this same table, so the
 * legend and the graph cannot drift apart.
 */
export const STATUS_STYLE: Record<TargetStatus, { cls: string; color: string; glyph: string; fill: boolean }> = {
    queued: { cls: 'statusQueued', color: '#d29922', glyph: '○', fill: false },
    running: { cls: 'statusRunning', color: '#2f81f7', glyph: '▶', fill: true },
    succeeded: { cls: 'statusSucceeded', color: '#2ea043', glyph: '✓', fill: true },
    failed: { cls: 'statusFailed', color: '#f85149', glyph: '✗', fill: true },
    skipped: { cls: 'statusSkipped', color: '#8b949e', glyph: '⊘', fill: true },
};

/**
 * Builds the Mermaid flowchart definition. Same edge semantics as the --plan HTML:
 * solid = execution dependency, dashed = order dependency, thick = trigger.
 * Arrows point in execution-flow direction (prerequisite --> dependent).
 */
export function toMermaid(graph: BuildGraph): string {
    const lines = ['flowchart TD'];
    for (const t of graph.targets) {
        const status = statusOf(t);
        lines.push(`  ${t.name}["${status ? `${STATUS_STYLE[status].glyph} ` : ''}${t.name}"]`);
    }
    for (const t of graph.targets) {
        t.dependsOn.forEach(d => lines.push(`  ${d} --> ${t.name}`));
        t.after.forEach(d => lines.push(`  ${d} -.-> ${t.name}`));
        // triggeredBy is the same edge seen from the other side - emitting triggers alone avoids duplicates
        t.triggers.forEach(d => lines.push(`  ${t.name} ==> ${d}`));
    }
    const defaults = graph.targets.filter(t => t.default).map(t => t.name);
    if (defaults.length > 0) {
        lines.push(`  class ${defaults.join(',')} defaultTarget`);
    }
    const unlisted = graph.targets.filter(t => !t.listed).map(t => t.name);
    if (unlisted.length > 0) {
        lines.push(`  class ${unlisted.join(',')} unlisted`);
    }
    // One class per status, e.g. `class A,B statusRunning`; targets with no known status get none.
    for (const status of TARGET_STATUSES) {
        const names = graph.targets.filter(t => statusOf(t) === status).map(t => t.name);
        if (names.length > 0) {
            lines.push(`  class ${names.join(',')} ${STATUS_STYLE[status].cls}`);
        }
    }
    lines.push('  classDef defaultTarget stroke-width:3px,font-weight:bold');
    lines.push('  classDef unlisted opacity:0.45,stroke-dasharray:3 3');
    // Statuses set colour only, never a border width: the bold border means "default target" and nothing
    // else. Translucent fills keep the node text readable in both light and dark themes.
    for (const status of TARGET_STATUSES) {
        const { cls, color, fill } = STATUS_STYLE[status];
        lines.push(`  classDef ${cls} ${fill ? `fill:${color}33,` : ''}stroke:${color}`);
    }
    return lines.join('\n');
}

/** The target's run state, or `undefined` when it has none or the value is not one this extension knows. */
export function statusOf(target: Target): TargetStatus | undefined {
    return TARGET_STATUSES.find(s => s === target.status);
}

/** Whether a target has any relation to expand in the tree. */
export function hasRelations(target: Target): boolean {
    return RELATIONS.some(r => target[r].length > 0);
}

/** Root order for the tree: listed targets first, then alphabetical. */
export function sortTargets(targets: readonly Target[]): Target[] {
    return targets
        .slice()
        .sort((a, b) => Number(b.listed) - Number(a.listed) || a.name.localeCompare(b.name));
}

/**
 * The expandable children of a target: one entry per related target, grouped by relation
 * in {@link RELATIONS} order. Names the graph doesn't declare are dropped.
 */
export function relatedTargets(target: Target, byName: ReadonlyMap<string, Target>): { relation: Relation; target: Target }[] {
    return RELATIONS.flatMap(relation =>
        target[relation]
            .map(name => byName.get(name))
            .filter((t): t is Target => t !== undefined)
            .map(t => ({ relation, target: t })));
}
