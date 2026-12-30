# Kubernetes RBAC — Least-Privilege Read-Only Access

Drift Radar is designed around one security principle: **we only ever touch what we say we touch**.

The Kubernetes collector performs **read-only** API calls only. It never requests `create`, `update`, `patch`, `delete`, `watch`, `pods/exec`, `pods/log`, or cluster-admin privileges.

## Permissions Requested

| API Group | Resource | Verbs | Why Drift Radar Needs It |
| --- | --- | --- | --- |
| `apps` | `deployments` | `get`, `list` | Reads service names, container images/tags, resource limits (`cpu`, `memory`), replica counts, runtime annotations, and `env` / `envFrom` references. |
| `""` (core) | `pods` | `get`, `list` | Matches running Pods to each Deployment's label selector to read Pod-level runtime annotations when omitted on the Deployment template (no `pods/log` or `pods/exec`). |
| `""` (core) | `configmaps` | `get`, `list` | Resolves non-sensitive configuration key/value pairs referenced by `envFrom.configMapRef` and `env.valueFrom.configMapKeyRef`. |
| `""` (core) | `secrets` | `get`, `list` | Detects **Secret key names only** (for example, confirming `WEBHOOK_SIGNING_KEY` exists in both staging and production) for `envFrom.secretRef` and `env.valueFrom.secretKeyRef`. |

## Honest Security Note About Kubernetes `secrets`

Standard Kubernetes RBAC **cannot** restrict `get`/`list` on `secrets` to return metadata or key names without the `data` field — the Kubernetes API server always sends base64-encoded `data` over TLS in the response body.

To uphold least-exposure guarantees inside the collector:

1. **Immediate key-only extraction**: `src/k8s/collector.ts` reads `Object.keys(secret.data ?? {})` and `Object.keys(secret.stringData ?? {})` in memory and immediately discards the raw `Secret` object before passing anything to the pure mapper.
2. **Constant placeholder values**: Every Secret-sourced environment variable is recorded as `"[secret:present]"` instead of its value. Even if a Secret holds a key whose name does **not** match `SENSITIVE_KEY_PATTERN` (for example, `DB_DSN` or `CUSTOM_KEY`), zero secret bytes ever leave the collector, enter `EnvironmentConfig`, or appear in any output mode (`terminal`, `--json`, or `--out`).
3. **Zero logging of Secret payloads**: Errors never serialize Kubernetes response bodies or Secret data.

> **Using Drift Radar in high-compliance clusters?** If your security policy prohibits granting `get`/`list` on `secrets` at all, remove the `secrets` rule from the YAML below and keep only `deployments`, `pods`, and `configmaps`. In a future flag (`--no-secret-list`), Drift Radar can rely purely on `valueFrom.secretKeyRef` references from Deployment specs.

## Permissions Explicitly NOT Requested

- **No write verbs**: `create`, `update`, `patch`, `delete`, `deletecollection`
- **No streaming watch**: `watch`
- **No shell / log access**: `pods/exec`, `pods/attach`, `pods/portforward`, `pods/log`
- **No broad discovery / escalation**: `nodes`, `namespaces`, `roles`, `rolebindings`, `clusterroles`, `serviceaccounts`, `tokenrequests`

---

## Option 1 (Recommended): Namespace-Scoped `Role` + `RoleBinding`

Apply this manifest in each target namespace (`staging` and `production`) so the ServiceAccount can read **only** those namespaces and nothing else in the cluster.

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: drift-radar-reader
  namespace: staging
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: drift-radar-readonly
  namespace: staging
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods", "configmaps", "secrets"]
    verbs: ["get", "list"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: drift-radar-readonly-binding
  namespace: staging
subjects:
  - kind: ServiceAccount
    name: drift-radar-reader
    namespace: staging
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: drift-radar-readonly
```

Repeat with `namespace: production` (or bind the `staging` ServiceAccount inside `production` if one CI job scans both namespaces in the same cluster).

---

## Option 2: `ClusterRole` + `ClusterRoleBinding` (Multi-Namespace Scanning)

Use this only when a single CI ServiceAccount must scan multiple namespaces without managing per-namespace `RoleBinding`s. Still strictly read-only on the exact four resources above:

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: drift-radar-reader
  namespace: drift-radar
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: drift-radar-readonly
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods", "configmaps", "secrets"]
    verbs: ["get", "list"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: drift-radar-readonly-binding
subjects:
  - kind: ServiceAccount
    name: drift-radar-reader
    namespace: drift-radar
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: drift-radar-readonly
```

## Verify Permissions

After applying the manifests, verify with `kubectl auth can-i`:

```bash
# Should print "yes"
kubectl auth can-i list deployments.apps -n staging --as=system:serviceaccount:staging:drift-radar-reader
kubectl auth can-i list pods -n staging --as=system:serviceaccount:staging:drift-radar-reader
kubectl auth can-i list configmaps -n staging --as=system:serviceaccount:staging:drift-radar-reader
kubectl auth can-i list secrets -n staging --as=system:serviceaccount:staging:drift-radar-reader

# Should print "no"
kubectl auth can-i create deployments.apps -n staging --as=system:serviceaccount:staging:drift-radar-reader
kubectl auth can-i delete configmaps -n staging --as=system:serviceaccount:staging:drift-radar-reader
kubectl auth can-i create pods --subresource=exec -n staging --as=system:serviceaccount:staging:drift-radar-reader
kubectl auth can-i get pods --subresource=log -n staging --as=system:serviceaccount:staging:drift-radar-reader
kubectl auth can-i list deployments.apps -n production --as=system:serviceaccount:staging:drift-radar-reader
```
