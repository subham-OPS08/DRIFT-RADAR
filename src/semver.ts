export type VersionDiff = 'none' | 'patch' | 'minor' | 'major' | 'unknown';

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | undefined;
}

const SEMVER_PATTERN =
  /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i;

/**
 * Parses a semver-like string (with optional leading `v`, optional patch,
 * optional prerelease, and optional build metadata). Returns `null` when the
 * input cannot be classified as semver (for example, `latest` or a git SHA).
 */
export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const match = SEMVER_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }

  const majorStr = match[1];
  const minorStr = match[2];
  const patchStr = match[3] ?? '0';
  if (majorStr === undefined || minorStr === undefined) {
    return null;
  }

  return {
    major: Number(majorStr),
    minor: Number(minorStr),
    patch: Number(patchStr),
    prerelease: match[4],
  };
}

/**
 * Classifies the difference between two version strings without external
 * dependencies. Build metadata and a leading `v` do not constitute drift.
 */
export function compareVersions(a: string, b: string): VersionDiff {
  const leftRaw = a.trim();
  const rightRaw = b.trim();
  if (leftRaw === rightRaw) {
    return 'none';
  }

  const left = parseSemver(leftRaw);
  const right = parseSemver(rightRaw);
  if (!left || !right) {
    return 'unknown';
  }

  if (left.major !== right.major) {
    return 'major';
  }
  if (left.minor !== right.minor) {
    return 'minor';
  }
  if (left.patch !== right.patch) {
    return 'patch';
  }
  if (left.prerelease !== right.prerelease) {
    return 'patch';
  }
  return 'none';
}
