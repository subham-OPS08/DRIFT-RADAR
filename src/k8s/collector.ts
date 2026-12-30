import {
  AppsV1Api,
  CoreV1Api,
  KubeConfig,
} from '@kubernetes/client-node';
import type { EnvironmentConfig } from '../types.js';
import {
  extractSecretKeys,
  mapNamespaceToEnvironmentConfig,
} from './mapper.js';
import {
  KubeCollectorError,
  type KubeCollectorOptions,
  type KubeReadOnlyAdapter,
  type SecretKeyMap,
} from './types.js';

function getHttpStatusCode(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  const record = err as Record<string, unknown>;
  if (typeof record['code'] === 'number') {
    return record['code'];
  }
  if (typeof record['statusCode'] === 'number') {
    return record['statusCode'];
  }
  const response = record['response'];
  if (typeof response === 'object' && response !== null) {
    const status = (response as Record<string, unknown>)['statusCode'];
    if (typeof status === 'number') {
      return status;
    }
  }
  return undefined;
}

function getNetworkErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  const record = err as Record<string, unknown>;
  if (typeof record['code'] === 'string') {
    return record['code'];
  }
  const cause = record['cause'];
  if (typeof cause === 'object' && cause !== null) {
    const causeCode = (cause as Record<string, unknown>)['code'];
    if (typeof causeCode === 'string') {
      return causeCode;
    }
  }
  return undefined;
}

/**
 * Translates Kubernetes client / transport errors into loud, actionable
 * `KubeCollectorError` messages without leaking response payloads or Secrets.
 */
export function classifyKubeError(
  err: unknown,
  resource: string,
  namespace: string,
  contextLabel: string,
): KubeCollectorError {
  if (err instanceof KubeCollectorError) {
    return err;
  }

  const status = getHttpStatusCode(err);
  if (status === 401) {
    return new KubeCollectorError(
      'PERMISSION_DENIED',
      `Authentication failed (HTTP 401) listing ${resource} in namespace "${namespace}" (context: ${contextLabel}). Check your kubeconfig credentials or ServiceAccount token.`,
      err,
    );
  }
  if (status === 403) {
    return new KubeCollectorError(
      'PERMISSION_DENIED',
      `Permission denied (HTTP 403) listing ${resource} in namespace "${namespace}" (context: ${contextLabel}). Drift Radar requires read-only get/list access — see RBAC.md.`,
      err,
    );
  }
  if (status === 404) {
    return new KubeCollectorError(
      'NOT_FOUND',
      `Namespace or resource not found (HTTP 404) while listing ${resource} in namespace "${namespace}" (context: ${contextLabel}).`,
      err,
    );
  }

  const netCode = getNetworkErrorCode(err);
  if (
    netCode === 'ECONNREFUSED' ||
    netCode === 'ENOTFOUND' ||
    netCode === 'ETIMEDOUT' ||
    netCode === 'ECONNRESET'
  ) {
    return new KubeCollectorError(
      'CLUSTER_UNREACHABLE',
      `Kubernetes cluster unreachable (${netCode}) while listing ${resource} in namespace "${namespace}" (context: ${contextLabel}). Verify the cluster is running and kubeconfig points to the right endpoint.`,
      err,
    );
  }

  const fallbackMsg = err instanceof Error ? err.message : String(err);
  return new KubeCollectorError(
    'API_ERROR',
    `Kubernetes API error listing ${resource} in namespace "${namespace}" (context: ${contextLabel}): ${fallbackMsg}`,
    err,
  );
}

function loadKubeConfig(options: {
  kubeconfigPath?: string;
  context?: string;
}): { kc: KubeConfig; contextLabel: string } {
  const kc = new KubeConfig();
  try {
    if (options.kubeconfigPath) {
      kc.loadFromFile(options.kubeconfigPath);
    } else {
      kc.loadFromDefault();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new KubeCollectorError(
      'KUBECONFIG_ERROR',
      `Failed to load kubeconfig${options.kubeconfigPath ? ` from "${options.kubeconfigPath}"` : ''}: ${message}`,
      err,
    );
  }

  if (options.context) {
    const exists = kc.getContexts().some((ctx) => ctx.name === options.context);
    if (!exists) {
      throw new KubeCollectorError(
        'KUBECONFIG_ERROR',
        `Kubeconfig context "${options.context}" was not found. Available contexts: ${
          kc.getContexts().map((c) => c.name).join(', ') || '<none>'
        }.`,
      );
    }
    kc.setCurrentContext(options.context);
  }

  const current = kc.getCurrentContext();
  if (!current) {
    throw new KubeCollectorError(
      'KUBECONFIG_ERROR',
      'No active kubeconfig context is set. Specify --context or update your kubeconfig.',
    );
  }

  return { kc, contextLabel: current };
}

function createReadOnlyAdapter(
  kc: KubeConfig,
  contextLabel: string,
): KubeReadOnlyAdapter {
  const appsApi = kc.makeApiClient(AppsV1Api);
  const coreApi = kc.makeApiClient(CoreV1Api);

  return {
    async listDeployments(namespace: string) {
      try {
        const res = await appsApi.listNamespacedDeployment({ namespace });
        return res.items;
      } catch (err) {
        throw classifyKubeError(err, 'deployments', namespace, contextLabel);
      }
    },

    async listPods(namespace: string) {
      try {
        const res = await coreApi.listNamespacedPod({ namespace });
        return res.items;
      } catch (err) {
        throw classifyKubeError(err, 'pods', namespace, contextLabel);
      }
    },

    async listConfigMaps(namespace: string) {
      try {
        const res = await coreApi.listNamespacedConfigMap({ namespace });
        return res.items;
      } catch (err) {
        throw classifyKubeError(err, 'configmaps', namespace, contextLabel);
      }
    },

    async listSecretKeys(namespace: string): Promise<SecretKeyMap> {
      try {
        const res = await coreApi.listNamespacedSecret({ namespace });
        // Immediately extract key names only and drop raw Secret objects.
        return extractSecretKeys(res.items);
      } catch (err) {
        throw classifyKubeError(err, 'secrets', namespace, contextLabel);
      }
    },
  };
}

/**
 * Collects a read-only snapshot from a live Kubernetes namespace and returns an
 * `EnvironmentConfig` object matching `src/types.ts` exactly so `src/diff.ts`
 * can consume it with zero changes.
 *
 * Strictly calls only read-only `list` operations on:
 *   - `apps/v1` Deployments
 *   - `v1` Pods
 *   - `v1` ConfigMaps
 *   - `v1` Secrets (key names only; values discarded immediately)
 */
export async function collectKubernetesEnvironment(
  options: KubeCollectorOptions,
): Promise<EnvironmentConfig> {
  const namespace = options.namespace.trim();
  if (namespace.length === 0) {
    throw new KubeCollectorError(
      'KUBECONFIG_ERROR',
      'Target Kubernetes namespace must be a non-empty string.',
    );
  }

  let adapter: KubeReadOnlyAdapter;
  if (options.adapter) {
    adapter = options.adapter;
  } else {
    const { kc, contextLabel } = loadKubeConfig({
      kubeconfigPath: options.kubeconfigPath,
      context: options.context,
    });
    adapter = createReadOnlyAdapter(kc, contextLabel);
  }

  const [deployments, pods, configMaps, secretKeys] = await Promise.all([
    adapter.listDeployments(namespace),
    adapter.listPods(namespace),
    adapter.listConfigMaps(namespace),
    adapter.listSecretKeys(namespace),
  ]);

  // Kubernetes LIST returns HTTP 200 with empty items[] for nonexistent namespaces.
  // Checking all four resources avoids requesting `namespaces: get` in RBAC while
  // still failing loudly instead of silently emitting an empty snapshot (real
  // namespaces contain at least the auto-managed `kube-root-ca.crt` ConfigMap).
  if (
    deployments.length === 0 &&
    pods.length === 0 &&
    configMaps.length === 0 &&
    secretKeys.size === 0
  ) {
    throw new KubeCollectorError(
      'NOT_FOUND',
      `Namespace "${namespace}" appears empty or does not exist (0 Deployments, 0 Pods, 0 ConfigMaps, 0 Secrets). Refusing to emit an empty config snapshot.`,
    );
  }

  const envConfig = mapNamespaceToEnvironmentConfig(
    {
      environment: options.environment ?? namespace,
      namespace,
      generatedAt: options.generatedAt ?? new Date().toISOString(),
      deployments,
      pods,
      configMaps,
      secretKeys,
    },
    options.onWarning,
  );

  // Optional third-party enrichment seams (no-op stubs unless caller supplies providers).
  if (options.featureFlagProvider || options.dependencyProvider) {
    for (const service of envConfig.services) {
      if (options.featureFlagProvider) {
        service.featureFlags = await options.featureFlagProvider.getFlags(
          service.name,
          envConfig.environment,
        );
      }
      if (options.dependencyProvider) {
        service.dependencies = await options.dependencyProvider.getDependencies(
          service.name,
          envConfig.environment,
        );
      }
    }
  }

  return envConfig;
}
