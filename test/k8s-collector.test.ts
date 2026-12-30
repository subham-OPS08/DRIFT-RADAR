import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  V1ConfigMap,
  V1Deployment,
  V1Pod,
  V1Secret,
} from '@kubernetes/client-node';
import { diffEnvironments } from '../src/diff.js';
import {
  KubeCollectorError,
  RUNTIME_LANGUAGE_ANNOTATION,
  RUNTIME_VERSION_ANNOTATION,
  SECRET_PRESENT_MARKER,
  classifyKubeError,
  collectKubernetesEnvironment,
  extractSecretKeys,
  mapNamespaceToEnvironmentConfig,
  parseImageRef,
  type KubeReadOnlyAdapter,
} from '../src/k8s/index.js';

function makeDeployment(overrides: Partial<V1Deployment> = {}): V1Deployment {
  return {
    metadata: {
      name: 'api-gateway',
      annotations: {
        [RUNTIME_LANGUAGE_ANNOTATION]: 'node',
        [RUNTIME_VERSION_ANNOTATION]: '20.18.0',
      },
    },
    spec: {
      replicas: 2,
      selector: { matchLabels: { app: 'api-gateway' } },
      template: {
        metadata: { labels: { app: 'api-gateway' } },
        spec: {
          containers: [
            {
              name: 'api-gateway',
              image: 'ghcr.io/acme/api-gateway:2.14.0',
              resources: { limits: { cpu: '500m', memory: '512Mi' } },
            },
          ],
        },
      },
    },
    ...overrides,
  };
}

describe('k8s mapper', () => {
  it('parses image refs including registry ports, digests, and untagged images', () => {
    assert.deepEqual(parseImageRef('busybox:1.36.1'), {
      image: 'busybox',
      imageTag: '1.36.1',
    });
    assert.deepEqual(parseImageRef('localhost:5000/org/app:2.0.0'), {
      image: 'localhost:5000/org/app',
      imageTag: '2.0.0',
    });
    assert.deepEqual(parseImageRef('ghcr.io/acme/app@sha256:abcdef1234'), {
      image: 'ghcr.io/acme/app',
      imageTag: 'sha256:abcdef1234',
    });
    assert.deepEqual(parseImageRef('ghcr.io/acme/app'), {
      image: 'ghcr.io/acme/app',
      imageTag: 'latest',
    });
    assert.throws(
      () => parseImageRef('   '),
      (err: unknown) =>
        err instanceof KubeCollectorError && err.code === 'MALFORMED_RESOURCE',
    );
  });

  it('extracts only Secret key names and discards values immediately', () => {
    const secrets: V1Secret[] = [
      {
        metadata: { name: 'app-secrets' },
        data: { API_KEY: 'c3VwZXItc2VjcmV0', DB_DSN: 'cG9zdGdyZXM6Ly9zZWNyZXQ=' },
        stringData: { EXTRA_KEY: 'raw-never-retained' },
      },
    ];
    const keyMap = extractSecretKeys(secrets);
    assert.deepEqual(
      [...(keyMap.get('app-secrets') ?? [])].sort(),
      ['API_KEY', 'DB_DSN', 'EXTRA_KEY'],
    );
  });

  it('maps Deployments, Pods, ConfigMaps, and Secret keys to EnvironmentConfig with zero secret leakage', () => {
    const rawSecretValue = 'VERY_SENSITIVE_DSN_NEVER_LEAK_ME';
    const deployment = makeDeployment({
      spec: {
        replicas: 3,
        selector: { matchLabels: { app: 'api-gateway' } },
        template: {
          metadata: { labels: { app: 'api-gateway' } },
          spec: {
            containers: [
              {
                name: 'api-gateway',
                image: 'ghcr.io/acme/api-gateway:2.14.0',
                envFrom: [
                  { configMapRef: { name: 'api-cm' } },
                  { secretRef: { name: 'api-sec' } },
                ],
                env: [
                  { name: 'LOG_LEVEL', value: 'warn' },
                  {
                    name: 'MISSING_CM_VAR',
                    valueFrom: {
                      configMapKeyRef: { name: 'does-not-exist', key: 'FOO' },
                    },
                  },
                  {
                    name: 'POD_NAME',
                    valueFrom: { fieldRef: { fieldPath: 'metadata.name' } },
                  },
                ],
                resources: { limits: { cpu: '1000m', memory: '1Gi' } },
              },
            ],
          },
        },
      },
    });

    const configMaps: V1ConfigMap[] = [
      {
        metadata: { name: 'api-cm' },
        data: { LOG_LEVEL: 'debug', TIMEOUT_MS: '5000' },
      },
    ];

    const secretKeys = extractSecretKeys([
      {
        metadata: { name: 'api-sec' },
        stringData: { DB_DSN: rawSecretValue, INTERNAL_TOKEN: rawSecretValue },
      },
    ]);

    const warnings: string[] = [];
    const envConfig = mapNamespaceToEnvironmentConfig(
      {
        environment: 'staging',
        namespace: 'staging',
        generatedAt: '2026-12-30T08:00:00Z',
        deployments: [deployment],
        pods: [],
        configMaps,
        secretKeys,
      },
      (msg) => warnings.push(msg),
    );

    const json = JSON.stringify(envConfig);
    assert.equal(json.includes(rawSecretValue), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /MISSING_CM_VAR/);

    const svc = envConfig.services[0];
    assert.ok(svc);
    assert.equal(svc.env['LOG_LEVEL'], 'warn'); // literal overrides ConfigMap
    assert.equal(svc.env['TIMEOUT_MS'], '5000');
    assert.equal(svc.env['DB_DSN'], SECRET_PRESENT_MARKER);
    assert.equal(svc.env['INTERNAL_TOKEN'], SECRET_PRESENT_MARKER);
    assert.equal(svc.env['POD_NAME'], '<fieldRef:metadata.name>');
    assert.deepEqual(svc.featureFlags, {});
    assert.deepEqual(svc.dependencies, {});
  });

  it('falls back to "unknown" runtime instead of guessing when annotations are missing', () => {
    const dep = makeDeployment({
      metadata: { name: 'worker' },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: 'worker' } },
        template: {
          metadata: { labels: { app: 'worker' } },
          spec: {
            containers: [{ name: 'worker', image: 'busybox:1.36.1' }],
          },
        },
      },
    });
    const podWithRuntime: V1Pod = {
      metadata: {
        name: 'worker-abc',
        labels: { app: 'worker' },
        annotations: { [RUNTIME_VERSION_ANNOTATION]: '3.12.7' },
      },
    };

    const withoutPod = mapNamespaceToEnvironmentConfig({
      environment: 'staging',
      namespace: 'staging',
      generatedAt: '2026-12-30T08:00:00Z',
      deployments: [dep],
      pods: [],
      configMaps: [],
      secretKeys: new Map(),
    });
    assert.deepEqual(withoutPod.services[0]?.runtime, {
      language: 'unknown',
      version: 'unknown',
    });

    const withPod = mapNamespaceToEnvironmentConfig({
      environment: 'staging',
      namespace: 'staging',
      generatedAt: '2026-12-30T08:00:00Z',
      deployments: [dep],
      pods: [podWithRuntime],
      configMaps: [],
      secretKeys: new Map(),
    });
    assert.deepEqual(withPod.services[0]?.runtime, {
      language: 'unknown',
      version: '3.12.7',
    });
  });

  it('throws MALFORMED_RESOURCE when a Deployment has no containers or invalid primary-container annotation', () => {
    const emptyDep = makeDeployment({
      metadata: { name: 'broken' },
      spec: {
        selector: { matchLabels: { app: 'broken' } },
        template: { spec: { containers: [] } },
      },
    });
    assert.throws(
      () =>
        mapNamespaceToEnvironmentConfig({
          environment: 'staging',
          namespace: 'staging',
          generatedAt: '2026-12-30T08:00:00Z',
          deployments: [emptyDep],
          pods: [],
          configMaps: [],
          secretKeys: new Map(),
        }),
      (err: unknown) =>
        err instanceof KubeCollectorError && err.code === 'MALFORMED_RESOURCE',
    );
  });
});

describe('k8s collector & error classification', () => {
  it('classifies HTTP 401, 403, 404, and ECONNREFUSED cleanly', () => {
    assert.equal(
      classifyKubeError({ code: 401 }, 'deployments', 'staging', 'ctx').code,
      'PERMISSION_DENIED',
    );
    const forbidden = classifyKubeError(
      { code: 403 },
      'secrets',
      'production',
      'ctx',
    );
    assert.equal(forbidden.code, 'PERMISSION_DENIED');
    assert.match(forbidden.message, /RBAC\.md/);
    assert.equal(
      classifyKubeError({ code: 404 }, 'pods', 'missing', 'ctx').code,
      'NOT_FOUND',
    );
    assert.equal(
      classifyKubeError({ code: 'ECONNREFUSED' }, 'deployments', 'staging', 'ctx')
        .code,
      'CLUSTER_UNREACHABLE',
    );
  });

  it('feeds collected staging & production snapshots straight into unchanged diffEnvironments', async () => {
    const makeAdapter = (tag: string, replicas: number): KubeReadOnlyAdapter => ({
      async listDeployments() {
        return [
          makeDeployment({
            spec: {
              replicas,
              selector: { matchLabels: { app: 'api-gateway' } },
              template: {
                metadata: { labels: { app: 'api-gateway' } },
                spec: {
                  containers: [
                    {
                      name: 'api-gateway',
                      image: `ghcr.io/acme/api-gateway:${tag}`,
                      resources: { limits: { cpu: '500m', memory: '512Mi' } },
                    },
                  ],
                },
              },
            },
          }),
        ];
      },
      async listPods() {
        return [];
      },
      async listConfigMaps() {
        return [];
      },
      async listSecretKeys() {
        return new Map();
      },
    });

    const staging = await collectKubernetesEnvironment({
      namespace: 'staging',
      adapter: makeAdapter('2.14.0', 2),
      generatedAt: '2026-12-30T08:00:00Z',
      featureFlagProvider: {
        async getFlags() {
          return { newRateLimiter: true };
        },
      },
    });
    const production = await collectKubernetesEnvironment({
      namespace: 'production',
      adapter: makeAdapter('2.13.1', 5),
      generatedAt: '2026-12-30T08:00:00Z',
      featureFlagProvider: {
        async getFlags() {
          return { newRateLimiter: false };
        },
      },
    });

    const report = diffEnvironments(staging, production, {
      generatedAt: '2026-12-30T08:05:00Z',
    });
    assert.equal(report.summary.high, 1);
    assert.equal(report.summary.medium, 1);
    assert.equal(report.summary.low, 1);
  });

  it('fails loudly when a namespace returns zero Deployments, Pods, ConfigMaps, and Secrets', async () => {
    const emptyAdapter: KubeReadOnlyAdapter = {
      async listDeployments() {
        return [];
      },
      async listPods() {
        return [];
      },
      async listConfigMaps() {
        return [];
      },
      async listSecretKeys() {
        return new Map();
      },
    };

    await assert.rejects(
      () =>
        collectKubernetesEnvironment({
          namespace: 'no-such-ns',
          adapter: emptyAdapter,
        }),
      (err: unknown) =>
        err instanceof KubeCollectorError && err.code === 'NOT_FOUND',
    );
  });
});
