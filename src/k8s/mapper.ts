import type {
  V1ConfigMap,
  V1Container,
  V1Deployment,
  V1Pod,
  V1Secret,
} from '@kubernetes/client-node';
import type {
  EnvironmentConfig,
  ResourceConfig,
  RuntimeConfig,
  ServiceConfig,
} from '../types.js';
import {
  KubeCollectorError,
  PRIMARY_CONTAINER_ANNOTATION,
  RUNTIME_LANGUAGE_ANNOTATION,
  RUNTIME_VERSION_ANNOTATION,
  SECRET_PRESENT_MARKER,
  type NamespaceSnapshot,
  type SecretKeyMap,
} from './types.js';

export interface ParsedImageRef {
  image: string;
  imageTag: string;
}

/**
 * Splits a container image reference into repository (`image`) and tag/digest
 * (`imageTag`). Handles registry ports (e.g. `localhost:5000/app:1.2.3`) and
 * digest references (e.g. `ghcr.io/org/app@sha256:...`).
 */
export function parseImageRef(rawImage: string): ParsedImageRef {
  const trimmed = rawImage.trim();
  if (trimmed.length === 0) {
    throw new KubeCollectorError(
      'MALFORMED_RESOURCE',
      'Container image reference must be a non-empty string.',
    );
  }

  const digestIdx = trimmed.indexOf('@');
  if (digestIdx > 0) {
    return {
      image: trimmed.slice(0, digestIdx),
      imageTag: trimmed.slice(digestIdx + 1),
    };
  }

  const lastSlash = trimmed.lastIndexOf('/');
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon > lastSlash) {
    const image = trimmed.slice(0, lastColon);
    const tag = trimmed.slice(lastColon + 1);
    return {
      image,
      imageTag: tag.length > 0 ? tag : 'latest',
    };
  }

  return {
    image: trimmed,
    imageTag: 'latest',
  };
}

/**
 * Extracts ONLY Secret names and their key names from raw `V1Secret` objects.
 * Raw base64 values and `stringData` values are never copied or retained.
 */
export function extractSecretKeys(secrets: readonly V1Secret[]): SecretKeyMap {
  const map = new Map<string, Set<string>>();
  for (const secret of secrets) {
    const name = secret.metadata?.name;
    if (!name) {
      continue;
    }
    const keys = new Set<string>();
    if (secret.data) {
      for (const key of Object.keys(secret.data)) {
        keys.add(key);
      }
    }
    if (secret.stringData) {
      for (const key of Object.keys(secret.stringData)) {
        keys.add(key);
      }
    }
    map.set(name, keys);
  }
  return map;
}

/**
 * Selects the primary container for a Deployment. Honors the
 * `drift-radar.io/primary-container` annotation when present, otherwise
 * falls back to `containers[0]`.
 */
export function selectPrimaryContainer(deployment: V1Deployment): V1Container {
  const name = deployment.metadata?.name ?? '<unnamed>';
  const containers = deployment.spec?.template?.spec?.containers;
  if (!containers || containers.length === 0) {
    throw new KubeCollectorError(
      'MALFORMED_RESOURCE',
      `Deployment "${name}" has no containers in spec.template.spec.containers.`,
    );
  }

  const preferred =
    deployment.metadata?.annotations?.[PRIMARY_CONTAINER_ANNOTATION] ??
    deployment.spec?.template?.metadata?.annotations?.[
      PRIMARY_CONTAINER_ANNOTATION
    ];

  if (preferred) {
    const match = containers.find((c) => c.name === preferred);
    if (!match) {
      throw new KubeCollectorError(
        'MALFORMED_RESOURCE',
        `Deployment "${name}" sets ${PRIMARY_CONTAINER_ANNOTATION}="${preferred}", but no container with that name exists.`,
      );
    }
    return match;
  }

  const first = containers[0];
  if (!first) {
    throw new KubeCollectorError(
      'MALFORMED_RESOURCE',
      `Deployment "${name}" has an empty primary container entry.`,
    );
  }
  return first;
}

/**
 * Returns Pods whose labels match all `spec.selector.matchLabels` entries on
 * the given Deployment.
 */
export function matchPodsToDeployment(
  deployment: V1Deployment,
  pods: readonly V1Pod[],
): V1Pod[] {
  const matchLabels = deployment.spec?.selector?.matchLabels;
  if (!matchLabels) {
    return [];
  }
  const requiredEntries = Object.entries(matchLabels);
  if (requiredEntries.length === 0) {
    return [];
  }

  return pods.filter((pod) => {
    const labels = pod.metadata?.labels;
    if (!labels) {
      return false;
    }
    return requiredEntries.every(([k, v]) => labels[k] === v);
  });
}

function readAnnotation(
  key: string,
  deployment: V1Deployment,
  matchedPods: readonly V1Pod[],
): string | undefined {
  const fromDeployment = deployment.metadata?.annotations?.[key]?.trim();
  if (fromDeployment) {
    return fromDeployment;
  }
  const fromTemplate =
    deployment.spec?.template?.metadata?.annotations?.[key]?.trim();
  if (fromTemplate) {
    return fromTemplate;
  }
  for (const pod of matchedPods) {
    const fromPod = pod.metadata?.annotations?.[key]?.trim();
    if (fromPod) {
      return fromPod;
    }
  }
  return undefined;
}

/**
 * Resolves `runtime.language` and `runtime.version` strictly from explicit
 * annotations on the Deployment, Pod template, or matched Pods. Never guesses:
 * returns `"unknown"` when the annotation is absent.
 */
export function resolveRuntime(
  deployment: V1Deployment,
  matchedPods: readonly V1Pod[],
): RuntimeConfig {
  return {
    language:
      readAnnotation(RUNTIME_LANGUAGE_ANNOTATION, deployment, matchedPods) ??
      'unknown',
    version:
      readAnnotation(RUNTIME_VERSION_ANNOTATION, deployment, matchedPods) ??
      'unknown',
  };
}

/**
 * Maps Deployment replicas and primary container resource limits into
 * `ResourceConfig`. Unset limits are explicitly marked `"unset"`.
 */
export function resolveResources(
  deployment: V1Deployment,
  container: V1Container,
): ResourceConfig {
  const limits = container.resources?.limits;
  return {
    cpuLimit: limits?.['cpu'] ?? 'unset',
    memoryLimit: limits?.['memory'] ?? 'unset',
    replicas: deployment.spec?.replicas ?? 1,
  };
}

/**
 * Resolves container environment variables in Kubernetes precedence order:
 *   1. `envFrom[].configMapRef` (keys + values from ConfigMaps)
 *   2. `envFrom[].secretRef` (keys only -> `[secret:present]`)
 *   3. `env[]` (literal value, configMapKeyRef, secretKeyRef, fieldRef, resourceFieldRef)
 */
export function resolveEnv(
  deploymentName: string,
  container: V1Container,
  configMapsByName: ReadonlyMap<string, V1ConfigMap>,
  secretKeys: SecretKeyMap,
  onWarning?: (message: string) => void,
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const source of container.envFrom ?? []) {
    const prefix = source.prefix ?? '';

    if (source.configMapRef?.name) {
      const cmName = source.configMapRef.name;
      const cm = configMapsByName.get(cmName);
      if (!cm) {
        if (!source.configMapRef.optional) {
          onWarning?.(
            `Deployment "${deploymentName}": referenced ConfigMap "${cmName}" was not found.`,
          );
        }
        continue;
      }
      for (const [k, v] of Object.entries(cm.data ?? {})) {
        env[`${prefix}${k}`] = v;
      }
    }

    if (source.secretRef?.name) {
      const secretName = source.secretRef.name;
      const keys = secretKeys.get(secretName);
      if (!keys) {
        if (!source.secretRef.optional) {
          onWarning?.(
            `Deployment "${deploymentName}": referenced Secret "${secretName}" was not found.`,
          );
        }
        continue;
      }
      for (const k of keys) {
        env[`${prefix}${k}`] = SECRET_PRESENT_MARKER;
      }
    }
  }

  for (const item of container.env ?? []) {
    if (!item.name) {
      continue;
    }

    if (item.value !== undefined) {
      env[item.name] = item.value;
      continue;
    }

    const valueFrom = item.valueFrom;
    if (!valueFrom) {
      continue;
    }

    if (valueFrom.configMapKeyRef) {
      const { name: cmName, key, optional } = valueFrom.configMapKeyRef;
      const cm = cmName ? configMapsByName.get(cmName) : undefined;
      const resolved = cm?.data?.[key];
      if (resolved !== undefined) {
        env[item.name] = resolved;
      } else if (!optional) {
        onWarning?.(
          `Deployment "${deploymentName}": env "${item.name}" references missing ConfigMap key "${cmName ?? '<none>'}.${key}".`,
        );
      }
      continue;
    }

    if (valueFrom.secretKeyRef) {
      const { name: secretName, key, optional } = valueFrom.secretKeyRef;
      const keys = secretName ? secretKeys.get(secretName) : undefined;
      if (keys?.has(key)) {
        env[item.name] = SECRET_PRESENT_MARKER;
      } else if (!optional) {
        onWarning?.(
          `Deployment "${deploymentName}": env "${item.name}" references missing Secret key "${secretName ?? '<none>'}.${key}".`,
        );
      } else {
        // Optional secretKeyRef still records presence only when found; omit if absent.
      }
      continue;
    }

    if (valueFrom.fieldRef?.fieldPath) {
      env[item.name] = `<fieldRef:${valueFrom.fieldRef.fieldPath}>`;
      continue;
    }

    if (valueFrom.resourceFieldRef?.resource) {
      env[item.name] = `<resourceFieldRef:${valueFrom.resourceFieldRef.resource}>`;
    }
  }

  return sortStringRecord(env);
}

function sortStringRecord(record: Record<string, string>): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
    const val = record[key];
    if (val !== undefined) {
      sorted[key] = val;
    }
  }
  return sorted;
}

/**
 * Pure mapper converting a Kubernetes `NamespaceSnapshot` (where Secrets are
 * already reduced to key names only) into Drift Radar's exact `EnvironmentConfig`
 * contract (`src/types.ts`). Zero I/O, deterministic output.
 *
 * `featureFlags` and `dependencies` are initialized to `{}` here; external
 * providers can enrich them via the `FeatureFlagProvider` / `DependencyProvider`
 * seams in `collector.ts`.
 */
export function mapNamespaceToEnvironmentConfig(
  snapshot: NamespaceSnapshot,
  onWarning?: (message: string) => void,
): EnvironmentConfig {
  const configMapsByName = new Map<string, V1ConfigMap>();
  for (const cm of snapshot.configMaps) {
    const name = cm.metadata?.name;
    if (name) {
      configMapsByName.set(name, cm);
    }
  }

  const services: ServiceConfig[] = [];
  for (const deployment of snapshot.deployments) {
    const name = deployment.metadata?.name?.trim();
    if (!name) {
      throw new KubeCollectorError(
        'MALFORMED_RESOURCE',
        `Encountered a Deployment without metadata.name in namespace "${snapshot.namespace}".`,
      );
    }

    const container = selectPrimaryContainer(deployment);
    if (!container.image) {
      throw new KubeCollectorError(
        'MALFORMED_RESOURCE',
        `Deployment "${name}" in namespace "${snapshot.namespace}" has a primary container without an image.`,
      );
    }

    const { image, imageTag } = parseImageRef(container.image);
    const matchedPods = matchPodsToDeployment(deployment, snapshot.pods);
    const runtime = resolveRuntime(deployment, matchedPods);
    const resources = resolveResources(deployment, container);
    const env = resolveEnv(
      name,
      container,
      configMapsByName,
      snapshot.secretKeys,
      onWarning,
    );

    services.push({
      name,
      image,
      imageTag,
      runtime,
      env,
      // TODO: Populate via FeatureFlagProvider (LaunchDarkly/Unleash integration).
      featureFlags: {},
      // TODO: Populate via DependencyProvider (lockfile / manifest integration).
      dependencies: {},
      resources,
    });
  }

  services.sort((a, b) => a.name.localeCompare(b.name));

  return {
    environment: snapshot.environment,
    generatedAt: snapshot.generatedAt,
    services,
  };
}
