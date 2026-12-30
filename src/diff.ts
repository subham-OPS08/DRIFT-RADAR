import { isSensitiveKey, redactIfSensitive } from './redact.js';
import { compareVersions, type VersionDiff } from './semver.js';
import type {
  DriftFinding,
  DriftReport,
  DriftSummary,
  EnvironmentConfig,
  ServiceConfig,
  Severity,
} from './types.js';

const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

export interface DiffOptions {
  /** Override report timestamp for deterministic tests. */
  generatedAt?: string;
}

function indexServices(config: EnvironmentConfig): Map<string, ServiceConfig> {
  const map = new Map<string, ServiceConfig>();
  for (const service of config.services) {
    if (map.has(service.name)) {
      throw new Error(
        `Duplicate service "${service.name}" in "${config.environment}" snapshot. Service names must be unique per environment.`,
      );
    }
    map.set(service.name, service);
  }
  return map;
}

function severityFromVersionDiff(diff: VersionDiff): Severity {
  switch (diff) {
    case 'major':
      return 'high';
    case 'minor':
    case 'unknown':
      return 'medium';
    case 'patch':
    case 'none':
      return 'low';
  }
}

function severityFromImageTagDiff(diff: VersionDiff): Severity {
  switch (diff) {
    case 'major':
    case 'unknown':
      return 'high';
    case 'minor':
      return 'medium';
    case 'patch':
    case 'none':
      return 'low';
  }
}

function describeVersionImpact(
  label: string,
  diff: VersionDiff,
  stagingVersion: string,
  productionVersion: string,
): string {
  switch (diff) {
    case 'major':
      return `Major ${label} version gap (${stagingVersion} in staging vs ${productionVersion} in production). Breaking API or behavior changes are likely to surface only after deploy.`;
    case 'minor':
      return `Minor ${label} version gap (${stagingVersion} in staging vs ${productionVersion} in production). New behavior, deprecations, or bug fixes may differ between environments.`;
    case 'patch':
      return `Patch ${label} version gap (${stagingVersion} in staging vs ${productionVersion} in production). Usually low risk, but security or regression fixes may be out of sync.`;
    case 'unknown':
      return `Non-semver ${label} version mismatch (${stagingVersion} in staging vs ${productionVersion} in production). Drift magnitude cannot be classified automatically — verify release parity manually.`;
    case 'none':
      return `${label} version formatting differs (${stagingVersion} vs ${productionVersion}) even though the underlying numeric version matches.`;
  }
}

function diffSingleService(
  staging: ServiceConfig,
  production: ServiceConfig,
): DriftFinding[] {
  const findings: DriftFinding[] = [];
  const service = staging.name;

  // Container image repository
  if (staging.image !== production.image) {
    findings.push({
      service,
      category: 'image',
      field: 'image',
      stagingValue: staging.image,
      productionValue: production.image,
      severity: 'high',
      explanation: `Staging and production pull from different container image repositories (${staging.image} vs ${production.image}), so staging tests may not validate the artifact deployed to production.`,
    });
  }

  // Container image tag
  if (staging.imageTag !== production.imageTag) {
    const tagDiff = compareVersions(staging.imageTag, production.imageTag);
    const severity = severityFromImageTagDiff(tagDiff);
    findings.push({
      service,
      category: 'image',
      field: 'imageTag',
      stagingValue: staging.imageTag,
      productionValue: production.imageTag,
      severity,
      explanation:
        tagDiff === 'unknown'
          ? `Container image tags differ (${staging.imageTag} vs ${production.imageTag}) and are not comparable semver versions. Staging is running a different build artifact than production.`
          : `Container image tag drift (${tagDiff}): ${staging.imageTag} in staging vs ${production.imageTag} in production. Staging is not exercising the exact production release artifact.`,
    });
  }

  // Runtime language
  if (
    staging.runtime.language.trim().toLowerCase() !==
    production.runtime.language.trim().toLowerCase()
  ) {
    findings.push({
      service,
      category: 'runtime',
      field: 'runtime.language',
      stagingValue: staging.runtime.language,
      productionValue: production.runtime.language,
      severity: 'high',
      explanation: `Different runtime languages (${staging.runtime.language} in staging vs ${production.runtime.language} in production). Test results from staging do not represent the production execution environment.`,
    });
  }

  // Runtime version
  if (staging.runtime.version !== production.runtime.version) {
    const versionDiff = compareVersions(
      staging.runtime.version,
      production.runtime.version,
    );
    findings.push({
      service,
      category: 'runtime',
      field: 'runtime.version',
      stagingValue: staging.runtime.version,
      productionValue: production.runtime.version,
      severity: severityFromVersionDiff(versionDiff),
      explanation: describeVersionImpact(
        `${production.runtime.language} runtime`,
        versionDiff,
        staging.runtime.version,
        production.runtime.version,
      ),
    });
  }

  // Environment variables (compare raw values; emit redacted values only)
  const envKeys = new Set([
    ...Object.keys(staging.env),
    ...Object.keys(production.env),
  ]);
  for (const key of envKeys) {
    const inStaging = Object.hasOwn(staging.env, key);
    const inProd = Object.hasOwn(production.env, key);
    const sensitive = isSensitiveKey(key);

    if (inStaging && !inProd) {
      const sVal = staging.env[key] ?? '';
      findings.push({
        service,
        category: 'env',
        field: `env.${key}`,
        stagingValue: redactIfSensitive(key, sVal),
        productionValue: null,
        severity: sensitive ? 'high' : 'medium',
        explanation: sensitive
          ? `Sensitive environment variable "${key}" is set in staging but missing in production (value redacted). This can break startup, authentication, or security posture in production.`
          : `Environment variable "${key}" is set in staging but missing in production. Production may crash or fall back to an unintended default value.`,
      });
      continue;
    }

    if (!inStaging && inProd) {
      const pVal = production.env[key] ?? '';
      findings.push({
        service,
        category: 'env',
        field: `env.${key}`,
        stagingValue: null,
        productionValue: redactIfSensitive(key, pVal),
        severity: sensitive ? 'high' : 'medium',
        explanation: sensitive
          ? `Sensitive environment variable "${key}" is set in production but missing in staging (value redacted). Staging tests are not covering the same auth or secret-dependent path.`
          : `Environment variable "${key}" is set in production but missing in staging. Staging may behave differently or bypass production-only configuration.`,
      });
      continue;
    }

    const rawStaging = staging.env[key] ?? '';
    const rawProd = production.env[key] ?? '';
    if (rawStaging !== rawProd) {
      const maskedStaging = redactIfSensitive(key, rawStaging);
      const maskedProd = redactIfSensitive(key, rawProd);
      findings.push({
        service,
        category: 'env',
        field: `env.${key}`,
        stagingValue: maskedStaging,
        productionValue: maskedProd,
        severity: 'medium',
        explanation: sensitive
          ? `Sensitive environment variable "${key}" differs between staging and production (raw values redacted; underlying values are not identical). Differing credentials are often intentional, so confirm production scopes, permissions, and rotation state match expectations.`
          : `Environment variable "${key}" differs between staging (${rawStaging}) and production (${rawProd}), which can cause environment-specific behavior changes that staging tests miss.`,
      });
    }
  }

  // Feature flags (always high severity)
  const flagKeys = new Set([
    ...Object.keys(staging.featureFlags),
    ...Object.keys(production.featureFlags),
  ]);
  for (const key of flagKeys) {
    const inStaging = Object.hasOwn(staging.featureFlags, key);
    const inProd = Object.hasOwn(production.featureFlags, key);

    if (inStaging && !inProd) {
      const sVal = staging.featureFlags[key] ?? false;
      findings.push({
        service,
        category: 'featureFlag',
        field: `featureFlags.${key}`,
        stagingValue: sVal,
        productionValue: null,
        severity: 'high',
        explanation: `Feature flag "${key}" is defined in staging (${sVal ? 'ON' : 'OFF'}) but missing in production. Production will fall back to its code default, meaning staging may be testing a different code path.`,
      });
      continue;
    }

    if (!inStaging && inProd) {
      const pVal = production.featureFlags[key] ?? false;
      findings.push({
        service,
        category: 'featureFlag',
        field: `featureFlags.${key}`,
        stagingValue: null,
        productionValue: pVal,
        severity: 'high',
        explanation: `Feature flag "${key}" is defined in production (${pVal ? 'ON' : 'OFF'}) but missing in staging. Production is executing a flagged code path that staging does not explicitly configure.`,
      });
      continue;
    }

    const sVal = staging.featureFlags[key] ?? false;
    const pVal = production.featureFlags[key] ?? false;
    if (sVal !== pVal) {
      findings.push({
        service,
        category: 'featureFlag',
        field: `featureFlags.${key}`,
        stagingValue: sVal,
        productionValue: pVal,
        severity: 'high',
        explanation: `Feature flag "${key}" is ${sVal ? 'ON' : 'OFF'} in staging but ${pVal ? 'ON' : 'OFF'} in production. Staging tested a different code path than users hit in production.`,
      });
    }
  }

  // Dependencies
  const depKeys = new Set([
    ...Object.keys(staging.dependencies),
    ...Object.keys(production.dependencies),
  ]);
  for (const dep of depKeys) {
    const inStaging = Object.hasOwn(staging.dependencies, dep);
    const inProd = Object.hasOwn(production.dependencies, dep);

    if (inStaging && !inProd) {
      const sVer = staging.dependencies[dep] ?? '';
      findings.push({
        service,
        category: 'dependency',
        field: `dependencies.${dep}`,
        stagingValue: sVer,
        productionValue: null,
        severity: 'high',
        explanation: `Dependency "${dep}" (${sVer}) is present in staging but absent in production. Code relying on this package can fail at runtime in production.`,
      });
      continue;
    }

    if (!inStaging && inProd) {
      const pVer = production.dependencies[dep] ?? '';
      findings.push({
        service,
        category: 'dependency',
        field: `dependencies.${dep}`,
        stagingValue: null,
        productionValue: pVer,
        severity: 'high',
        explanation: `Dependency "${dep}" (${pVer}) is present in production but absent in staging. Production carries an extra dependency not exercised during staging tests.`,
      });
      continue;
    }

    const sVer = staging.dependencies[dep] ?? '';
    const pVer = production.dependencies[dep] ?? '';
    if (sVer !== pVer) {
      const diff = compareVersions(sVer, pVer);
      findings.push({
        service,
        category: 'dependency',
        field: `dependencies.${dep}`,
        stagingValue: sVer,
        productionValue: pVer,
        severity: severityFromVersionDiff(diff),
        explanation: describeVersionImpact(
          `dependency "${dep}"`,
          diff,
          sVer,
          pVer,
        ),
      });
    }
  }

  // Resources (always low severity — affects load, throttling, OOM risk)
  if (staging.resources.cpuLimit !== production.resources.cpuLimit) {
    findings.push({
      service,
      category: 'resources',
      field: 'resources.cpuLimit',
      stagingValue: staging.resources.cpuLimit,
      productionValue: production.resources.cpuLimit,
      severity: 'low',
      explanation: `CPU limit differs (${staging.resources.cpuLimit} in staging vs ${production.resources.cpuLimit} in production). Throttling and latency under load may not show up in staging.`,
    });
  }

  if (staging.resources.memoryLimit !== production.resources.memoryLimit) {
    findings.push({
      service,
      category: 'resources',
      field: 'resources.memoryLimit',
      stagingValue: staging.resources.memoryLimit,
      productionValue: production.resources.memoryLimit,
      severity: 'low',
      explanation: `Memory limit differs (${staging.resources.memoryLimit} in staging vs ${production.resources.memoryLimit} in production). Garbage collection pressure or OOM kills may behave differently under real traffic.`,
    });
  }

  if (staging.resources.replicas !== production.resources.replicas) {
    findings.push({
      service,
      category: 'resources',
      field: 'resources.replicas',
      stagingValue: staging.resources.replicas,
      productionValue: production.resources.replicas,
      severity: 'low',
      explanation: `Replica count differs (${staging.resources.replicas} in staging vs ${production.resources.replicas} in production). Multi-instance issues like race conditions, connection pool exhaustion, or cache skew may stay hidden in staging.`,
    });
  }

  return findings;
}

function summarize(findings: readonly DriftFinding[]): DriftSummary {
  const summary: DriftSummary = { total: findings.length, high: 0, medium: 0, low: 0 };
  for (const finding of findings) {
    summary[finding.severity] += 1;
  }
  return summary;
}

function sortFindings(findings: DriftFinding[]): DriftFinding[] {
  return [...findings].sort((a, b) => {
    const serviceCmp = a.service.localeCompare(b.service);
    if (serviceCmp !== 0) return serviceCmp;
    const sevCmp = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevCmp !== 0) return sevCmp;
    const catCmp = a.category.localeCompare(b.category);
    if (catCmp !== 0) return catCmp;
    return a.field.localeCompare(b.field);
  });
}

/**
 * Pure diff engine: compares a staging and production `EnvironmentConfig`
 * snapshot and returns a structured, secret-redacted `DriftReport`.
 * Performs zero I/O so future live collectors (e.g. Kubernetes) can plug in
 * with no changes here.
 */
export function diffEnvironments(
  staging: EnvironmentConfig,
  production: EnvironmentConfig,
  options: DiffOptions = {},
): DriftReport {
  const stagingMap = indexServices(staging);
  const productionMap = indexServices(production);
  const serviceNames = new Set([...stagingMap.keys(), ...productionMap.keys()]);

  const findings: DriftFinding[] = [];

  for (const name of serviceNames) {
    const sService = stagingMap.get(name);
    const pService = productionMap.get(name);

    if (sService && !pService) {
      findings.push({
        service: name,
        category: 'service',
        field: 'service',
        stagingValue: 'present',
        productionValue: null,
        severity: 'high',
        explanation: `Service "${name}" exists in staging but is missing from production. Staging traffic or integration tests may depend on a service that is not deployed in production.`,
      });
      continue;
    }

    if (!sService && pService) {
      findings.push({
        service: name,
        category: 'service',
        field: 'service',
        stagingValue: null,
        productionValue: 'present',
        severity: 'high',
        explanation: `Service "${name}" exists in production but is missing from staging. Production workloads running in this service receive zero pre-production validation.`,
      });
      continue;
    }

    if (sService && pService) {
      findings.push(...diffSingleService(sService, pService));
    }
  }

  const sortedFindings = sortFindings(findings);

  return {
    stagingEnvironment: staging.environment,
    productionEnvironment: production.environment,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    stagingGeneratedAt: staging.generatedAt,
    productionGeneratedAt: production.generatedAt,
    findings: sortedFindings,
    summary: summarize(sortedFindings),
  };
}

/** Returns true if `severity` meets or exceeds the gating `threshold`. */
export function severityMeetsThreshold(
  severity: Severity,
  threshold: Severity,
): boolean {
  return SEVERITY_RANK[severity] <= SEVERITY_RANK[threshold];
}

/** Returns true if the report contains at least one finding at or above `failOn`. */
export function shouldFailReport(
  report: DriftReport,
  failOn: Severity,
): boolean {
  return report.findings.some((finding) =>
    severityMeetsThreshold(finding.severity, failOn),
  );
}
