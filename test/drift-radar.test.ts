import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { diffEnvironments, shouldFailReport } from '../src/diff.js';
import {
  isSensitiveKey,
  maskSecretValue,
  redactIfSensitive,
} from '../src/redact.js';
import { formatJsonReport, formatTerminalReport } from '../src/report.js';
import { compareVersions } from '../src/semver.js';
import type { EnvironmentConfig, ServiceConfig } from '../src/types.js';

function makeService(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    name: 'orders-api',
    image: 'ghcr.io/acme/orders-api',
    imageTag: '1.0.0',
    runtime: { language: 'node', version: '20.18.0' },
    env: { LOG_LEVEL: 'info' },
    featureFlags: { fastCheckout: true },
    dependencies: { express: '4.21.1' },
    resources: { cpuLimit: '500m', memoryLimit: '512Mi', replicas: 2 },
    ...overrides,
  };
}

function makeEnv(
  environment: string,
  services: ServiceConfig[],
): EnvironmentConfig {
  return {
    environment,
    generatedAt: '2026-12-30T00:00:00Z',
    services,
  };
}

describe('redact', () => {
  it('detects all required sensitive key keywords case-insensitively', () => {
    const sensitive = [
      'APP_SECRET',
      'auth_token',
      'DB_PASSWORD',
      'stripe_api_key',
      'RSA_PRIVATE_KEY',
      'GCP_CREDENTIAL',
      'OAUTH_HEADER',
      'TLS_CERT_PEM',
      'WEBHOOK_SIGNING_KEY',
    ];
    for (const key of sensitive) {
      assert.equal(isSensitiveKey(key), true, `Expected ${key} to be sensitive`);
    }

    const safe = ['LOG_LEVEL', 'PORT', 'MAX_RETRY_ATTEMPTS', 'ISSUER_URL'];
    for (const key of safe) {
      assert.equal(isSensitiveKey(key), false, `Expected ${key} to be safe`);
    }
  });

  it('masks standard values as first2****last2 and short values fully', () => {
    assert.equal(maskSecretValue(''), '');
    assert.equal(maskSecretValue('abc'), '****');
    assert.equal(maskSecretValue('1234567'), '****');
    assert.equal(maskSecretValue('sk_placeholder_0090'), 'sk****90');
    assert.equal(redactIfSensitive('LOG_LEVEL', 'debug'), 'debug');
    assert.equal(redactIfSensitive('STRIPE_API_KEY', 'sk_live_abc190'), 'sk****90');
  });
});

describe('semver', () => {
  it('classifies none, patch, minor, major, and unknown differences', () => {
    assert.equal(compareVersions('1.2.3', '1.2.3'), 'none');
    assert.equal(compareVersions('v1.2.3', '1.2.3'), 'none');
    assert.equal(compareVersions('1.2.3+build.1', '1.2.3+build.2'), 'none');
    assert.equal(compareVersions('1.2.3', '1.2.4'), 'patch');
    assert.equal(compareVersions('1.2.3-beta.1', '1.2.3'), 'patch');
    assert.equal(compareVersions('1.2.3', '1.3.0'), 'minor');
    assert.equal(compareVersions('18.20', '20.18.0'), 'major');
    assert.equal(compareVersions('latest', '1.2.3'), 'unknown');
    assert.equal(compareVersions('sha-abc123', 'sha-def456'), 'unknown');
  });
});

describe('diffEnvironments', () => {
  it('returns an empty report when snapshots match', () => {
    const svc = makeService();
    const report = diffEnvironments(
      makeEnv('staging', [svc]),
      makeEnv('production', [svc]),
      { generatedAt: '2026-12-30T01:00:00Z' },
    );

    assert.equal(report.summary.total, 0);
    assert.equal(shouldFailReport(report, 'low'), false);

    const text = formatTerminalReport(report, { color: false });
    assert.match(text, /No drift detected/);
  });

  it('rejects duplicate service names in the same snapshot', () => {
    const dup = makeService();
    assert.throws(
      () =>
        diffEnvironments(
          makeEnv('staging', [dup, dup]),
          makeEnv('production', [dup]),
        ),
      /Duplicate service/,
    );
  });

  it('detects missing services, redacts secrets, and scales severities correctly', () => {
    const stagingSecret = 'sk_raw_secret_staging_90';
    const prodSecret = 'sk_raw_secret_production_42';
    const staging = makeEnv('staging', [
      makeService({
        imageTag: '1.2.0',
        runtime: { language: 'node', version: '20.18.0' },
        env: {
          STRIPE_API_KEY: stagingSecret,
          SHARED_NON_SECRET: 'alpha',
          STAGING_ONLY_SECRET: 'st_secret_value_11',
        },
        featureFlags: { fastCheckout: true },
        dependencies: {
          stripe: '14.12.0',
          pg: '8.13.1',
          axios: '0.27.2',
        },
        resources: { cpuLimit: '500m', memoryLimit: '512Mi', replicas: 2 },
      }),
      makeService({ name: 'staging-only-worker' }),
    ]);

    const production = makeEnv('production', [
      makeService({
        imageTag: '1.1.0',
        runtime: { language: 'node', version: '18.20.4' },
        env: {
          STRIPE_API_KEY: prodSecret,
          SHARED_NON_SECRET: 'beta',
        },
        featureFlags: { fastCheckout: false },
        dependencies: {
          stripe: '14.9.0',
          pg: '8.13.0',
          axios: '1.7.0',
        },
        resources: { cpuLimit: '1000m', memoryLimit: '1Gi', replicas: 4 },
      }),
      makeService({ name: 'prod-only-worker' }),
    ]);

    const report = diffEnvironments(staging, production, {
      generatedAt: '2026-12-30T01:00:00Z',
    });

    // Ensure no raw secret value leaks in report, JSON, or terminal text
    const json = formatJsonReport(report);
    const term = formatTerminalReport(report, { color: false });
    for (const secret of [stagingSecret, prodSecret, 'st_secret_value_11']) {
      assert.equal(json.includes(secret), false);
      assert.equal(term.includes(secret), false);
    }

    const byField = new Map(
      report.findings.map((f) => [`${f.service}:${f.field}`, f]),
    );

    assert.equal(byField.get('staging-only-worker:service')?.severity, 'high');
    assert.equal(byField.get('prod-only-worker:service')?.severity, 'high');
    assert.equal(byField.get('orders-api:imageTag')?.severity, 'medium');
    assert.equal(byField.get('orders-api:runtime.version')?.severity, 'high');
    assert.equal(byField.get('orders-api:featureFlags.fastCheckout')?.severity, 'high');
    assert.equal(byField.get('orders-api:env.STRIPE_API_KEY')?.stagingValue, 'sk****90');
    assert.equal(byField.get('orders-api:env.STRIPE_API_KEY')?.productionValue, 'sk****42');
    assert.equal(byField.get('orders-api:env.STAGING_ONLY_SECRET')?.severity, 'high');
    assert.equal(byField.get('orders-api:dependencies.stripe')?.severity, 'medium');
    assert.equal(byField.get('orders-api:dependencies.pg')?.severity, 'low');
    assert.equal(byField.get('orders-api:dependencies.axios')?.severity, 'high');
    assert.equal(byField.get('orders-api:resources.replicas')?.severity, 'low');
    assert.equal(term.includes('\x1b['), false);
  });

  it('applies --fail-on threshold gating properly', () => {
    const base = makeService();
    const lowOnly = diffEnvironments(
      makeEnv('staging', [base]),
      makeEnv('production', [
        makeService({ resources: { ...base.resources, replicas: 5 } }),
      ]),
    );
    assert.equal(shouldFailReport(lowOnly, 'high'), false);
    assert.equal(shouldFailReport(lowOnly, 'medium'), false);
    assert.equal(shouldFailReport(lowOnly, 'low'), true);
  });
});
