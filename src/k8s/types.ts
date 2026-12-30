import type {
  V1ConfigMap,
  V1Deployment,
  V1Pod,
} from '@kubernetes/client-node';

export const RUNTIME_LANGUAGE_ANNOTATION = 'drift-radar.io/runtime-language';
export const RUNTIME_VERSION_ANNOTATION = 'drift-radar.io/runtime-version';
export const PRIMARY_CONTAINER_ANNOTATION = 'drift-radar.io/primary-container';

/**
 * Constant sentinel stored for every environment variable sourced from a
 * Kubernetes Secret. Secret values are discarded immediately after key names
 * are extracted so zero secret bytes ever leave the collector — even when a
 * Secret key name does not match `SENSITIVE_KEY_PATTERN`.
 */
export const SECRET_PRESENT_MARKER = '[secret:present]';

export type KubeCollectorErrorCode =
  | 'KUBECONFIG_ERROR'
  | 'CLUSTER_UNREACHABLE'
  | 'PERMISSION_DENIED'
  | 'NOT_FOUND'
  | 'MALFORMED_RESOURCE'
  | 'API_ERROR';

export class KubeCollectorError extends Error {
  public readonly code: KubeCollectorErrorCode;

  constructor(code: KubeCollectorErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'KubeCollectorError';
    this.code = code;
  }
}

/**
 * Maps Secret name -> set of key names only (values are never retained).
 */
export type SecretKeyMap = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Pure data bundle passed into `mapNamespaceToEnvironmentConfig`.
 * Notice Secrets are represented strictly as key-name sets — never raw objects.
 */
export interface NamespaceSnapshot {
  environment: string;
  namespace: string;
  generatedAt: string;
  deployments: readonly V1Deployment[];
  pods: readonly V1Pod[];
  configMaps: readonly V1ConfigMap[];
  secretKeys: SecretKeyMap;
}

/**
 * Extension seam for third-party feature-flag providers (e.g. LaunchDarkly,
 * Unleash). Explicitly out of scope for the Kubernetes collector itself.
 *
 * TODO: Implement external feature-flag provider adapters that satisfy this
 * interface and pass them into `collectKubernetesEnvironment`.
 */
export interface FeatureFlagProvider {
  getFlags(serviceName: string, environment: string): Promise<Record<string, boolean>>;
}

/**
 * Extension seam for dependency manifest parsers (e.g. package-lock.json,
 * go.sum, poetry.lock). Explicitly out of scope for the Kubernetes collector.
 *
 * TODO: Implement dependency manifest providers that satisfy this interface
 * and pass them into `collectKubernetesEnvironment`.
 */
export interface DependencyProvider {
  getDependencies(
    serviceName: string,
    environment: string,
  ): Promise<Record<string, string>>;
}

/**
 * Narrow read-only adapter over the Kubernetes API so the collector can be
 * unit-tested without a live cluster and audited for least-privilege calls.
 */
export interface KubeReadOnlyAdapter {
  listDeployments(namespace: string): Promise<readonly V1Deployment[]>;
  listPods(namespace: string): Promise<readonly V1Pod[]>;
  listConfigMaps(namespace: string): Promise<readonly V1ConfigMap[]>;
  /**
   * Must extract ONLY Secret key names and immediately discard raw Secret values.
   */
  listSecretKeys(namespace: string): Promise<SecretKeyMap>;
}

export interface KubeCollectorOptions {
  /** Target Kubernetes namespace to scan. */
  namespace: string;
  /** Logical environment label stored in EnvironmentConfig (defaults to namespace). */
  environment?: string;
  /** Optional kubeconfig context name (enables multi-cluster staging/prod scans). */
  context?: string;
  /** Optional explicit kubeconfig file path (otherwise default discovery / in-cluster). */
  kubeconfigPath?: string;
  /** Override generatedAt timestamp for deterministic tests. */
  generatedAt?: string;
  /** Optional seam for feature-flag enrichment (stubbed to `{}` by default). */
  featureFlagProvider?: FeatureFlagProvider;
  /** Optional seam for dependency enrichment (stubbed to `{}` by default). */
  dependencyProvider?: DependencyProvider;
  /** Optional warning sink (e.g. missing ConfigMap/Secret reference). */
  onWarning?: (message: string) => void;
  /** Optional injected adapter for unit tests. */
  adapter?: KubeReadOnlyAdapter;
}
