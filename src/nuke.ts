import * as fs from 'fs';
import * as path from 'path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'bin', 'obj', '.vs', 'out']);
const MAX_DEPTH = 3;
const BUILD_PROJECT = '_build.csproj';
const NUKE_REFERENCE = /\b(?:Include|Update|Remove)\s*=\s*["']Nuke\./i;

function isDirectory(p: string): boolean {
    try {
        return fs.statSync(p).isDirectory();
    } catch {
        return false;
    }
}

/** The migrator renames a `.nuke/` directory; a legacy single file or an empty folder is not worth migrating. */
function hasNukeDirectory(dir: string): boolean {
    const nuke = path.join(dir, '.nuke');
    try {
        return isDirectory(nuke) && fs.readdirSync(nuke).length > 0;
    } catch {
        return false;
    }
}

function referencesNuke(csproj: string): boolean {
    try {
        return NUKE_REFERENCE.test(fs.readFileSync(csproj, 'utf8'));
    } catch {
        return false;
    }
}

/** Case-insensitive: `Build/` is as common as `build/` on Windows and macOS. */
const isBuildDirName = (name: string): boolean => name.toLowerCase() === 'build';

/** The build project belonging to `dir`: its own `_build.csproj`, else the one in a `build/` child. */
function findBuildProject(dir: string, entries: fs.Dirent[]): string | undefined {
    if (entries.some(e => e.isFile() && e.name === BUILD_PROJECT)) {
        return path.join(dir, BUILD_PROJECT);
    }
    for (const e of entries) {
        if (e.isDirectory() && isBuildDirName(e.name)) {
            const candidate = path.join(dir, e.name, BUILD_PROJECT);
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
    }
    return undefined;
}

/**
 * Unmigrated NUKE repositories at or below `folder` (a few levels deep, for nested repos).
 * A repository counts when it has a non-empty `.nuke/` directory, or a `_build.csproj` that still
 * references `Nuke.*` (any quote style, `Include`/`Update`/`Remove`), and it has no `.fallout/` yet.
 * A `.nuke/` directory next to a build project that references no `Nuke.*` is a Fallout build on the
 * legacy layout, not a NUKE one. The root never leaves `folder`, even when `folder` is itself `build/`.
 */
export function findNukeRoots(folder: string): string[] {
    const roots = new Set<string>();
    const walk = (dir: string, depth: number): void => {
        if (isDirectory(path.join(dir, '.fallout'))) {
            return;
        }
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        const project = findBuildProject(dir, entries);
        const projectIsNotNuke = project !== undefined && !referencesNuke(project);
        if (hasNukeDirectory(dir) && !projectIsNotNuke) {
            roots.add(dir);
        }
        if (entries.some(e => e.isFile() && e.name === BUILD_PROJECT) && referencesNuke(path.join(dir, BUILD_PROJECT))) {
            roots.add(depth > 0 && isBuildDirName(path.basename(dir)) ? path.dirname(dir) : dir);
        }
        if (depth >= MAX_DEPTH) {
            return;
        }
        for (const e of entries) {
            if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) {
                walk(path.join(dir, e.name), depth + 1);
            }
        }
    };
    walk(folder, 0);
    // A csproj in a child maps to the parent root, which the walk above may not have checked for .fallout/.
    return [...roots].filter(r => !isDirectory(path.join(r, '.fallout')));
}
