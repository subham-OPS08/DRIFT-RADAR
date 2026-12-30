import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { FeatureFlagProvider } from '../k8s/types.js';

export type FlagProviderKind = 'launchdarkly' | 'unleash' | 'file';

export class ProviderError extends Error {
  public readonly provider: string;

  constructor(provider: string, message: string, cause?: unknown) {
    super(`[${provider}] ${message}`, cause !== undefined ? { cause } : undefined);
    this.name = 'ProviderError';
    this.provider = provider;
  }
}

export interface LaunchDarklyOptions {
  apiKey: string;
  projectKey: string;
  /** Override base URL (useful for EU region, Relay Proxy, or tests). */
  baseUrl?: string;
  /** Optional LaunchDarkly tag to filter flags per service (`{service}` placeholder supported). */
  tagTemplate?: string;
  fetchImpl?: typeof fetch;
}

interface LaunchDarklyFlagItem {
  key?: string;
  tags?: string[];
  environments?: Record<string, { on?: boolean }>;
}

interface LaunchDarklyFlagsResponse {
  items?: LaunchDarklyFlagItem[];
}

/**
 * Read-only LaunchDarkly REST API v2 provider.
 * Uses Node's built-in `fetch` — zero extra runtime dependencies.
 * Never includes the API key in error messages.
 */
export class LaunchDarklyFlagProvider implements FeatureFlagProvider {
  private readonly apiKey: string;
  private readonly projectKey: string;
  private readonly baseUrl: string;
  private readonly tagTemplate?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly cache = new Map<string, LaunchDarklyFlagItem[]>();

  constructor(options: LaunchDarklyOptions) {
    if (!options.apiKey.trim()) {
      throw new ProviderError('launchdarkly', 'API key must be non-empty.');
    }
    if (!options.projectKey.trim()) {
      throw new ProviderError('launchdarkly', 'Project key must be non-empty.');
    }
    this.apiKey = options.apiKey.trim();
    this.projectKey = options.projectKey.trim();
    this.baseUrl = (options.baseUrl ?? 'https://app.launchdarkly.com').replace(
      /\/+$/,
      '',
    );
    this.tagTemplate = options.tagTemplate;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async fetchFlags(environment: string): Promise<LaunchDarklyFlagItem[]> {
    const cached = this.cache.get(environment);
    if (cached) {
      return cached;
    }

    const url = `${this.baseUrl}/api/v2/flags/${encodeURIComponent(this.projectKey)}?env=${encodeURIComponent(environment)}&limit=100`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: this.apiKey,
          Accept: 'application/json',
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProviderError(
        'launchdarkly',
        `Network error fetching flags for environment "${environment}": ${msg}`,
        err,
      );
    }

    if (res.status === 401 || res.status === 403) {
      throw new ProviderError(
        'launchdarkly',
        `Authentication/authorization failed (HTTP ${res.status}) for project "${this.projectKey}" (env: "${environment}"). Ensure the token has reader permissions.`,
      );
    }
    if (!res.ok) {
      throw new ProviderError(
        'launchdarkly',
        `API returned HTTP ${res.status} for project "${this.projectKey}" (env: "${environment}").`,
      );
    }

    const payload = (await res.json()) as LaunchDarklyFlagsResponse;
    const items = Array.isArray(payload.items) ? payload.items : [];
    this.cache.set(environment, items);
    return items;
  }

  async getFlags(
    serviceName: string,
    environment: string,
  ): Promise<Record<string, boolean>> {
    const items = await this.fetchFlags(environment);
    const requiredTag = this.tagTemplate
      ? this.tagTemplate.replaceAll('{service}', serviceName)
      : undefined;

    const flags: Record<string, boolean> = {};
    for (const item of items) {
      if (!item.key) {
        continue;
      }
      if (requiredTag && !(item.tags ?? []).includes(requiredTag)) {
        continue;
      }
      const envState = item.environments?.[environment];
      if (typeof envState?.on === 'boolean') {
        flags[item.key] = envState.on;
      }
    }

    return sortBooleanRecord(flags);
  }
}

export interface UnleashOptions {
  baseUrl: string;
  apiToken: string;
  project?: string;
  fetchImpl?: typeof fetch;
}

interface UnleashEnvironment {
  name?: string;
  enabled?: boolean;
}

interface UnleashFeature {
  name?: string;
  environments?: UnleashEnvironment[];
}

interface UnleashFeaturesResponse {
  features?: UnleashFeature[];
}

/**
 * Read-only Unleash Admin API provider (`/api/admin/projects/:project/features`).
 * Uses Node's built-in `fetch` — zero extra runtime dependencies.
 * Never includes the API token in error messages.
 */
export class UnleashFlagProvider implements FeatureFlagProvider {
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly project: string;
  private readonly fetchImpl: typeof fetch;
  private cachedFeatures: UnleashFeature[] | undefined;

  constructor(options: UnleashOptions) {
    if (!options.baseUrl.trim()) {
      throw new ProviderError('unleash', 'Base URL must be non-empty.');
    }
    if (!options.apiToken.trim()) {
      throw new ProviderError('unleash', 'API token must be non-empty.');
    }
    this.baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
    this.apiToken = options.apiToken.trim();
    this.project = (options.project ?? 'default').trim();
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async fetchFeatures(): Promise<UnleashFeature[]> {
    if (this.cachedFeatures) {
      return this.cachedFeatures;
    }

    const url = `${this.baseUrl}/api/admin/projects/${encodeURIComponent(this.project)}/features`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: this.apiToken,
          Accept: 'application/json',
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProviderError(
        'unleash',
        `Network error fetching features for project "${this.project}": ${msg}`,
        err,
      );
    }

    if (res.status === 401 || res.status === 403) {
      throw new ProviderError(
        'unleash',
        `Authentication/authorization failed (HTTP ${res.status}) for Unleash project "${this.project}". Ensure the token can read feature toggles.`,
      );
    }
    if (!res.ok) {
      throw new ProviderError(
        'unleash',
        `Unleash API returned HTTP ${res.status} for project "${this.project}".`,
      );
    }

    const payload = (await res.json()) as UnleashFeaturesResponse;
    const features = Array.isArray(payload.features) ? payload.features : [];
    this.cachedFeatures = features;
    return features;
  }

  async getFlags(
    _serviceName: string,
    environment: string,
  ): Promise<Record<string, boolean>> {
    const features = await this.fetchFeatures();
    const flags: Record<string, boolean> = {};

    for (const feature of features) {
      if (!feature.name) {
        continue;
      }
      const envEntry = (feature.environments ?? []).find(
        (e) => e.name === environment,
      );
      if (typeof envEntry?.enabled === 'boolean') {
        flags[feature.name] = envEntry.enabled;
      }
    }

    return sortBooleanRecord(flags);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sortBooleanRecord(
  record: Record<string, boolean>,
): Record<string, boolean> {
  const sorted: Record<string, boolean> = {};
  for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
    const val = record[key];
    if (val !== undefined) {
      sorted[key] = val;
    }
  }
  return sorted;
}

/**
 * Local JSON feature-flag provider supporting either:
 *   - Per-service map: `{ "api-gateway": { "newRateLimiter": true } }`
 *   - Flat shared map: `{ "newRateLimiter": true }`
 * Ideal for GitOps flag exports, air-gapped CI, and local demos.
 */
export class JsonFileFlagProvider implements FeatureFlagProvider {
  private readonly filePath: string;
  private loaded:
    | { mode: 'flat'; flags: Record<string, boolean> }
    | { mode: 'byService'; services: Record<string, Record<string, boolean>> }
    | undefined;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private async ensureLoaded(): Promise<
    NonNullable<JsonFileFlagProvider['loaded']>
  > {
    if (this.loaded) {
      return this.loaded;
    }

    let raw: string;
    try {
      raw = await readFile(resolve(this.filePath), 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProviderError(
        'file',
        `Failed to read feature flags file "${this.filePath}": ${msg}`,
        err,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProviderError(
        'file',
        `Invalid JSON in feature flags file "${this.filePath}": ${msg}`,
        err,
      );
    }

    if (!isPlainObject(parsed)) {
      throw new ProviderError(
        'file',
        `Feature flags file "${this.filePath}" must contain a JSON object.`,
      );
    }

    const entries = Object.entries(parsed);
    if (entries.length === 0) {
      this.loaded = { mode: 'flat', flags: {} };
      return this.loaded;
    }

    const allBooleans = entries.every(([, v]) => typeof v === 'boolean');
    if (allBooleans) {
      const flags: Record<string, boolean> = {};
      for (const [k, v] of entries) {
        flags[k] = v as boolean;
      }
      this.loaded = { mode: 'flat', flags: sortBooleanRecord(flags) };
      return this.loaded;
    }

    const services: Record<string, Record<string, boolean>> = {};
    for (const [serviceName, value] of entries) {
      if (!isPlainObject(value)) {
        throw new ProviderError(
          'file',
          `Feature flags file "${this.filePath}": entry "${serviceName}" must map flag names to booleans.`,
        );
      }
      const flags: Record<string, boolean> = {};
      for (const [flagKey, flagVal] of Object.entries(value)) {
        if (typeof flagVal !== 'boolean') {
          throw new ProviderError(
            'file',
            `Feature flags file "${this.filePath}": "${serviceName}.${flagKey}" must be a boolean.`,
          );
        }
        flags[flagKey] = flagVal;
      }
      services[serviceName] = sortBooleanRecord(flags);
    }

    this.loaded = { mode: 'byService', services };
    return this.loaded;
  }

  async getFlags(serviceName: string): Promise<Record<string, boolean>> {
    const loaded = await this.ensureLoaded();
    if (loaded.mode === 'flat') {
      return { ...loaded.flags };
    }
    return { ...(loaded.services[serviceName] ?? {}) };
  }
}
