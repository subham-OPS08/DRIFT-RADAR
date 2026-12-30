import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { diffEnvironments } from '../src/diff.js';
import {
  JsonFileFlagProvider,
  LaunchDarklyFlagProvider,
  ManifestDependencyProvider,
  ProviderError,
  UnleashFlagProvider,
  parseGoMod,
  parsePackageJson,
  parsePackageLockJson,
  parseRequirementsTxt,
} from '../src/providers/index.js';
import type { EnvironmentConfig } from '../src/types.js';

describe('feature flag providers', () => {
  it('fetches LaunchDarkly flags per service tag and never leaks API key on error', async () => {
    const fakeKey = 'api-fake-ld-secret-token-12345';
    const provider = new LaunchDarklyFlagProvider({
      apiKey: fakeKey,
      projectKey: 'acme',
      tagTemplate: 'service:{service}',
      fetchImpl: async (url, init) => {
        assert.match(String(url), /\/api\/v2\/flags\/acme\?env=staging/);
        assert.equal(new Headers(init?.headers).get('authorization'), fakeKey);
        return new Response(
          JSON.stringify({
            items: [
              {
                key: 'newRateLimiter',
                tags: ['service:api-gateway'],
                environments: { staging: { on: true } },
              },
              {
                key: 'otherFlag',
                tags: ['service:billing'],
                environments: { staging: { on: false } },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const flags = await provider.getFlags('api-gateway', 'staging');
    assert.deepEqual(flags, { newRateLimiter: true });

    const unauthorized = new LaunchDarklyFlagProvider({
      apiKey: fakeKey,
      projectKey: 'acme',
      fetchImpl: async () => new Response('nope', { status: 401 }),
    });
    await assert.rejects(
      () => unauthorized.getFlags('api-gateway', 'staging'),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.equal(err.message.includes(fakeKey), false);
        assert.match(err.message, /HTTP 401/);
        return true;
      },
    );
  });

  it('fetches Unleash toggles for a target environment', async () => {
    const provider = new UnleashFlagProvider({
      baseUrl: 'https://unleash.example.com/',
      apiToken: 'fake-unleash-token',
      project: 'core',
      fetchImpl: async (url) => {
        assert.equal(
          String(url),
          'https://unleash.example.com/api/admin/projects/core/features',
        );
        return new Response(
          JSON.stringify({
            features: [
              {
                name: 'instantPayouts',
                environments: [
                  { name: 'staging', enabled: true },
                  { name: 'production', enabled: false },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    assert.deepEqual(await provider.getFlags('payments', 'staging'), {
      instantPayouts: true,
    });
    assert.deepEqual(await provider.getFlags('payments', 'production'), {
      instantPayouts: false,
    });
  });

  it('reads both per-service and flat JSON feature-flag files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dr-flags-'));
    try {
      const byServicePath = join(dir, 'by-service.json');
      await writeFile(
        byServicePath,
        JSON.stringify({
          'api-gateway': { newRateLimiter: true },
        }),
      );
      const byService = new JsonFileFlagProvider(byServicePath);
      assert.deepEqual(await byService.getFlags('api-gateway'), {
        newRateLimiter: true,
      });
      assert.deepEqual(await byService.getFlags('unknown-svc'), {});

      const flatPath = join(dir, 'flat.json');
      await writeFile(flatPath, JSON.stringify({ globalFlag: false }));
      const flat = new JsonFileFlagProvider(flatPath);
      assert.deepEqual(await flat.getFlags('any-svc'), { globalFlag: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('dependency manifest parsers', () => {
  it('parses package.json dependencies and strips simple range prefixes', () => {
    const result = parsePackageJson(
      JSON.stringify({
        dependencies: { express: '^4.21.1', pino: '~9.5.0', lodash: '4.17.21' },
        devDependencies: { typescript: '5.7.2' },
      }),
    );
    assert.deepEqual(result, {
      express: '4.21.1',
      lodash: '4.17.21',
      pino: '9.5.0',
    });
  });

  it('parses package-lock.json v3 direct dependencies only (ignoring transitives)', () => {
    const result = parsePackageLockJson(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { express: '^4.19.0' } },
          'node_modules/express': { version: '4.21.1' },
          'node_modules/accepts': { version: '1.3.8' },
        },
      }),
    );
    assert.deepEqual(result, { express: '4.21.1' });
  });

  it('parses go.mod direct require entries and skips // indirect lines', () => {
    const result = parseGoMod(`
      module github.com/acme/svc
      go 1.22
      require (
        github.com/jackc/pgx/v5 v5.7.1
        golang.org/x/sys v0.25.0 // indirect
      )
      require github.com/stretchr/testify v1.9.0
    `);
    assert.deepEqual(result, {
      'github.com/jackc/pgx/v5': 'v5.7.1',
      'github.com/stretchr/testify': 'v1.9.0',
    });
  });

  it('parses requirements.txt entries ignoring comments, flags, and markers', () => {
    const result = parseRequirementsTxt(`
      # Core deps
      -r base.txt
      boto3==1.35.36
      requests>=2.32.3; python_version >= "3.10" # http client
      pydantic~=2.9.2
    `);
    assert.deepEqual(result, {
      boto3: '1.35.36',
      pydantic: '2.9.2',
      requests: '2.32.3',
    });
  });

  it('prefers package-lock.json over package.json and feeds into unchanged diffEnvironments', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dr-deps-'));
    try {
      const sDir = join(dir, 'staging', 'api');
      const pDir = join(dir, 'prod', 'api');
      await mkdir(sDir, { recursive: true });
      await mkdir(pDir, { recursive: true });

      await writeFile(
        join(sDir, 'package.json'),
        JSON.stringify({ dependencies: { express: '^4.18.0' } }),
      );
      await writeFile(
        join(sDir, 'package-lock.json'),
        JSON.stringify({
          packages: {
            '': { dependencies: { express: '^4.18.0' } },
            'node_modules/express': { version: '4.21.1' },
          },
        }),
      );
      await writeFile(
        join(pDir, 'package.json'),
        JSON.stringify({ dependencies: { express: '^4.19.2' } }),
      );

      const sDeps = await new ManifestDependencyProvider(
        join(dir, 'staging'),
      ).getDependencies('api');
      const pDeps = await new ManifestDependencyProvider(
        join(dir, 'prod'),
      ).getDependencies('api');

      const base = (env: string, deps: Record<string, string>): EnvironmentConfig => ({
        environment: env,
        generatedAt: '2026-12-30T00:00:00Z',
        services: [
          {
            name: 'api',
            image: 'acme/api',
            imageTag: '1.0.0',
            runtime: { language: 'node', version: '20.18.0' },
            env: {},
            featureFlags: {},
            dependencies: deps,
            resources: { cpuLimit: '500m', memoryLimit: '512Mi', replicas: 2 },
          },
        ],
      });

      const report = diffEnvironments(
        base('staging', sDeps),
        base('production', pDeps),
      );
      assert.equal(report.summary.medium, 1);
      assert.equal(report.findings[0]?.stagingValue, '4.21.1');
      assert.equal(report.findings[0]?.productionValue, '4.19.2');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
