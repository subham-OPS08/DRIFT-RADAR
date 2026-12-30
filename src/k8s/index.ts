export { classifyKubeError, collectKubernetesEnvironment } from './collector.js';
export {
  extractSecretKeys,
  mapNamespaceToEnvironmentConfig,
  matchPodsToDeployment,
  parseImageRef,
  resolveEnv,
  resolveResources,
  resolveRuntime,
  selectPrimaryContainer,
} from './mapper.js';
export {
  KubeCollectorError,
  PRIMARY_CONTAINER_ANNOTATION,
  RUNTIME_LANGUAGE_ANNOTATION,
  RUNTIME_VERSION_ANNOTATION,
  SECRET_PRESENT_MARKER,
  type DependencyProvider,
  type FeatureFlagProvider,
  type KubeCollectorErrorCode,
  type KubeCollectorOptions,
  type KubeReadOnlyAdapter,
  type NamespaceSnapshot,
  type SecretKeyMap,
} from './types.js';
