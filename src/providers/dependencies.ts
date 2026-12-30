import { access, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DependencyProvider } from '../k8s/types.js';
import { ProviderError } from './feature-flags.js';

function normalizeNpmRange(version: string): string {
  return version.trim().replace(/^[~^=]+/, '');
}

function sortRecord(record: Record<string, string>): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
    const val = record[key];
    if (val !== undefined) {
      sorted[key] = val;
    }
  }
  return sorted;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses runtime `dependencies` from an npm `package.json`.
 * Strips leading `^`, `~`, or `=` range prefixes so semver comparisons in
 * `src/semver.ts` classify minor/patch/major gaps accurately.
 */
export function parsePackageJson(content: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ProviderError('dependencies', `Invalid package.json: ${msg}`, err);
  }

  if (!isPlainObject(parsed)) {
    throw new ProviderError(
      'dependencies',
      'package.json root must be a JSON object.',
    );
  }

  const deps: Record<string, string> = {};
  const rawDeps = parsed['dependencies'];
  if (isPlainObject(rawDeps)) {
    for (const [name, version] of Object.entries(rawDeps)) {
      if (typeof version === 'string' && version.trim().length > 0) {
        deps[name] = normalizeNpmRange(version);
      }
    }
  }
  return sortRecord(deps);
}

/**
 * Parses resolved top-level dependencies from `package-lock.json` (lockfile v1,
 * v2, and v3). When lockfile v2/v3 is present, reads only direct dependencies
 * listed under `packages[""].dependencies` so reports stay focused on app code
 * rather than hundreds of transitive packages.
 */
export function parsePackageLockJson(content: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ProviderError(
      'dependencies',
      `Invalid package-lock.json: ${msg}`,
      err,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new ProviderError(
      'dependencies',
      'package-lock.json root must be a JSON object.',
    );
  }

  const deps: Record<string, string> = {};

  const packages = parsed['packages'];
  if (isPlainObject(packages)) {
    const rootPkg = packages[''];
    const directNames =
      isPlainObject(rootPkg) && isPlainObject(rootPkg['dependencies'])
        ? Object.keys(rootPkg['dependencies'])
        : undefined;

    if (directNames) {
      for (const name of directNames) {
        const entry = packages[`node_modules/${name}`];
        if (isPlainObject(entry) && typeof entry['version'] === 'string') {
          deps[name] = entry['version'];
        }
      }
      return sortRecord(deps);
    }
  }

  // Fallback for lockfile v1
  const v1Deps = parsed['dependencies'];
  if (isPlainObject(v1Deps)) {
    for (const [name, entry] of Object.entries(v1Deps)) {
      if (isPlainObject(entry) && typeof entry['version'] === 'string') {
        deps[name] = entry['version'];
      }
    }
  }

  return sortRecord(deps);
}

/**
 * Parses direct `require` entries from a Go `go.mod` file.
 * Skips lines marked `// indirect`.
 */
export function parseGoMod(content: string): Record<string, string> {
  const deps: Record<string, string> = {};
  const lines = content.split(/\r?\n/);
  let inRequireBlock = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('//')) {
      continue;
    }

    if (inRequireBlock) {
      if (line === ')') {
        inRequireBlock = false;
        continue;
      }
      if (/\/\/\s*indirect\b/i.test(line)) {
        continue;
      }
      const code = line.split('//')[0]?.trim() ?? '';
      const parts = code.split(/\s+/);
      if (parts.length >= 2 && parts[0] && parts[1]) {
        deps[parts[0]] = parts[1];
      }
      continue;
    }

    if (/^require\s*\($/.test(line)) {
      inRequireBlock = true;
      continue;
    }

    const singleMatch = /^require\s+(\S+)\s+(\S+)(.*)$/.exec(line);
    if (singleMatch && singleMatch[1] && singleMatch[2]) {
      const trailing = singleMatch[3] ?? '';
      if (!/\/\/\s*indirect\b/i.test(trailing)) {
        deps[singleMatch[1]] = singleMatch[2];
      }
    }
  }

  return sortRecord(deps);
}

/**
 * Parses Python dependencies from a `requirements.txt` file.
 * Supports `==`, `>=`, `~=`, `<=`, and strips inline comments and PEP 508
 * environment markers (`; ...`).
 */
export function parseRequirementsTxt(content: string): Record<string, string> {
  const deps: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const noComment = rawLine.split('#')[0]?.trim() ?? '';
    if (
      noComment.length === 0 ||
      noComment.startsWith('-') // skip -r, --index-url, etc.
    ) {
      continue;
    }

    const noMarker = noComment.split(';')[0]?.trim() ?? '';
    const match = /^([A-Za-z0-9._-]+(?:\[[^\]]+\])?)\s*(?:==|~=|>=|<=)\s*([^\s,]+)$/.exec(
      noMarker,
    );
    if (match && match[1] && match[2]) {
      deps[match[1]] = match[2];
    }
  }

  return sortRecord(deps);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads dependency manifests for each service from a local directory.
 * Checks `<baseDir>/<serviceName>/` first, then falls back to `<baseDir>/`.
 * Supports `package-lock.json` (preferred over `package.json`), `package.json`,
 * `go.mod`, and `requirements.txt`.
 */
export class ManifestDependencyProvider implements DependencyProvider {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = resolve(baseDir);
  }

  async getDependencies(serviceName: string): Promise<Record<string, string>> {
    const serviceDir = join(this.baseDir, serviceName);
    const targetDir = (await fileExists(serviceDir)) ? serviceDir : this.baseDir;
    const merged: Record<string, string> = {};

    const lockPath = join(targetDir, 'package-lock.json');
    const pkgPath = join(targetDir, 'package.json');
    if (await fileExists(lockPath)) {
      const content = await readFile(lockPath, 'utf8');
      Object.assign(merged, parsePackageLockJson(content));
    } else if (await fileExists(pkgPath)) {
      const content = await readFile(pkgPath, 'utf8');
      Object.assign(merged, parsePackageJson(content));
    }

    const goModPath = join(targetDir, 'go.mod');
    if (await fileExists(goModPath)) {
      const content = await readFile(goModPath, 'utf8');
      Object.assign(merged, parseGoMod(content));
    }

    const reqPath = join(targetDir, 'requirements.txt');
    if (await fileExists(reqPath)) {
      const content = await readFile(reqPath, 'utf8');
      Object.assign(merged, parseRequirementsTxt(content));
    }

    return sortRecord(merged);
  }
}
