# Drift Radar

Detect configuration drift between staging and production **before** it causes a production outage.

Engineering teams' staging and production environments quietly diverge over time — different runtime versions, feature flags enabled in one environment and disabled in the other, dependencies out of sync, mismatched environment variables, or services present in only one manifest. Nobody notices until code that passed every test in staging breaks in production, because staging was testing the wrong configuration all along.

**Drift Radar** compares two `EnvironmentConfig` snapshots, redacts secret-looking environment variable values in every output mode, ranks each difference by risk (`high`, `medium`, `low`), and explains in plain English why it matters.

## Design Principles

- **Pure diff engine (`src/diff.ts`)**: zero I/O, deterministic ordering, strict TypeScript types. Any future collector (Kubernetes, Terraform, Argo CD, LaunchDarkly) can emit `EnvironmentConfig` with zero changes to the diff logic.
- **Redaction at the boundary (`src/redact.ts`)**: sensitive env var keys are masked inside the diff engine before a `DriftReport` is ever constructed. Raw secrets never appear in terminal output, `--json`, or `--out`.
- **CI-first gating**: predictable exit codes (`0` pass, `1` qualifying drift, `2` input/usage error) and machine-readable JSON output for automated PR checks.
- **Minimal dependencies**: only `chalk`, `commander`, and `@kubernetes/client-node` (for live cluster scanning with proper kubeconfig, TLS, exec-auth, and in-cluster ServiceAccount support) at runtime; zero external semver, validation, or test frameworks.

## Installation

Requires Node.js **>= 20**.

```bash
npm install
npm run build
```

Run directly with Node, or link the `driftradar` binary globally:

```bash
# Run without linking
node dist/cli.js scan --staging sample-configs/staging.json --production sample-configs/production.json

# Or link globally
npm link
driftradar scan --staging sample-configs/staging.json --production sample-configs/production.json
```

Run the unit test suite (uses Node's built-in `node:test`):

```bash
npm test
```

## CLI Usage

```text
driftradar scan --staging <path> --production <path> [options]
```

| Flag | Required | Default | Description |
| --- | --- | --- | --- |
| `--staging <path>` | Yes | — | Path to the staging `EnvironmentConfig` JSON snapshot |
| `--production <path>` | Yes | — | Path to the production `EnvironmentConfig` JSON snapshot |
| `--json` | No | `false` | Print machine-readable JSON to stdout instead of formatted text |
| `--out <path>` | No | — | Also write the report to a file (JSON when `--json` is set, ANSI-free plain text otherwise) |
| `--fail-on <severity>` | No | `high` | Exit non-zero if any finding meets or exceeds `high`, `medium`, or `low` |

### Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | No drift detected, or all findings are below `--fail-on` |
| `1` | Qualifying drift found (meets or exceeds `--fail-on`) |
| `2` | Invalid CLI usage, unreadable file, malformed JSON, or schema validation error |

### Secret Redaction Rules

Any environment variable whose key matches (case-insensitive):

`secret`, `token`, `password`, `api_key`, `private_key`, `credential`, `auth`, `cert`, or `signing_key`

is masked before entering `DriftReport`:

- Values of 8+ characters show only the first two and last two characters (for example, `sk****90`).
- Values shorter than 8 characters mask completely to `****` so short secrets are never exposed.
- Empty strings remain `""`.
- Raw values are still compared internally so differences are accurately detected even if masked previews look alike.

### Example Output

Running against the bundled sample configs (`sample-configs/staging.json` vs `sample-configs/production.json`):

```text
Drift Radar Report
Comparing staging (2026-12-30T07:00:00Z) → production (2026-12-30T07:05:00Z)

api-gateway (7 findings)
  ✖ HIGH    featureFlags.newRateLimiter [featureFlag]
            staging: ON  →  production: OFF
            Feature flag "newRateLimiter" is ON in staging but OFF in production. Staging tested a different code path than users hit in production.
  ✖ HIGH    runtime.version [runtime]
            staging: 20.18.0  →  production: 18.20.4
            Major node runtime version gap (20.18.0 in staging vs 18.20.4 in production). Breaking API or behavior changes are likely to surface only after deploy.
  ▲ MEDIUM  env.INTERNAL_AUTH_TOKEN [env]
            staging: to****12  →  production: to****30
            Sensitive environment variable "INTERNAL_AUTH_TOKEN" differs between staging and production (raw values redacted; underlying values are not identical). Differing credentials are often intentional, so confirm production scopes, permissions, and rotation state match expectations.
  ▲ MEDIUM  imageTag [image]
            staging: 2.14.0  →  production: 2.13.1
            Container image tag drift (minor): 2.14.0 in staging vs 2.13.1 in production. Staging is not exercising the exact production release artifact.
  ● LOW     resources.cpuLimit [resources]
            staging: 500m  →  production: 2000m
            CPU limit differs (500m in staging vs 2000m in production). Throttling and latency under load may not show up in staging.
  ● LOW     resources.memoryLimit [resources]
            staging: 512Mi  →  production: 2Gi
            Memory limit differs (512Mi in staging vs 2Gi in production). Garbage collection pressure or OOM kills may behave differently under real traffic.
  ● LOW     resources.replicas [resources]
            staging: 2  →  production: 6
            Replica count differs (2 in staging vs 6 in production). Multi-instance issues like race conditions, connection pool exhaustion, or cache skew may stay hidden in staging.

audit-worker (1 finding)
  ✖ HIGH    service [service]
            staging: <missing>  →  production: present
            Service "audit-worker" exists in production but is missing from staging. Production workloads running in this service receive zero pre-production validation.

...

Summary: 25 findings (5 high, 9 medium, 11 low)
```

## Live Kubernetes Scanning

Drift Radar includes a **read-only** Kubernetes collector (`src/k8s/`) that queries live namespaces and produces the exact same `EnvironmentConfig` shape used by JSON snapshot scans — with **zero changes to `src/diff.ts`**.

See [RBAC.md](RBAC.md) for the exact least-privilege `Role`/`ClusterRole` YAML, per-permission justifications, and the honest security note on Kubernetes `secrets`.

### CLI Commands

```bash
# Scan two namespaces live (single cluster)
node dist/cli.js scan --staging-ns staging --production-ns production

# Scan two separate clusters (multi-cluster)
node dist/cli.js scan \
  --staging-ns staging --staging-context staging-cluster \
  --production-ns production --production-context prod-cluster \
  --fail-on high

# Export a single namespace snapshot to JSON (Secrets contain "[secret:present]" only)
node dist/cli.js collect --namespace staging --out staging-snapshot.json
```

Additional flags for live mode: `--kubeconfig <path>`, `--environment <name>` (`collect` only), `--json`, `--out <path>`, and `--fail-on <high|medium|low>`.

### Field-by-Field Mapping

| `EnvironmentConfig` Field | Kubernetes Source |
| --- | --- |
| `name` | `Deployment.metadata.name` |
| `image` / `imageTag` | Primary container (`drift-radar.io/primary-container` annotation, else `containers[0]`); handles registry ports, digests (`@sha256:...`), and defaults untagged images to `latest` |
| `resources.cpuLimit` / `memoryLimit` | Primary container `resources.limits` (or `"unset"`) |
| `resources.replicas` | `Deployment.spec.replicas` (defaults to `1`) |
| `runtime.language` / `runtime.version` | `drift-radar.io/runtime-language` and `drift-radar.io/runtime-version` annotations (checked on Deployment, Pod template, then matching Pods); defaults honestly to `"unknown"` — never guessed |
| `env` | Merged in Kubernetes precedence: `envFrom.configMapRef` → `envFrom.secretRef` → `env[]` literal / `configMapKeyRef` / `secretKeyRef` / `fieldRef` / `resourceFieldRef`. Secret values are discarded immediately after extracting key names and stored as `"[secret:present]"` |
| `featureFlags` | Stubbed to `{}` behind the `FeatureFlagProvider` interface (`TODO`: LaunchDarkly / Unleash) |
| `dependencies` | Stubbed to `{}` behind the `DependencyProvider` interface (`TODO`: lockfile / manifest parsers) |

### Reproduce the Local Cluster Test Environment

Using **Docker Desktop** (Kubernetes enabled in Settings → Kubernetes → Enable Kubernetes):

```bash
kubectl config current-context   # should print: docker-desktop
kubectl get nodes                # should show Ready

# Seed staging and production with deliberate drift
kubectl apply -f k8s-examples/staging.yaml
kubectl apply -f k8s-examples/production.yaml

# Run Drift Radar live against the cluster
node dist/cli.js scan --staging-ns staging --production-ns production
```

Using **`kind`** instead of Docker Desktop Kubernetes:

```bash
kind create cluster --name drift-radar
kubectl apply -f k8s-examples/staging.yaml
kubectl apply -f k8s-examples/production.yaml
node dist/cli.js scan --staging-ns staging --production-ns production
```

### Real Live Cluster Output

```text
Drift Radar Report
Comparing staging (2026-12-30T09:14:42.146Z) → production (2026-12-30T09:14:42.159Z)

api-gateway (9 findings)
  ✖ HIGH    env.WEBHOOK_SIGNING_KEY [env]
            staging: <missing>  →  production: [s****t]
  ✖ HIGH    runtime.version [runtime]
            staging: 20.18.0  →  production: 18.20.4
  ▲ MEDIUM  env.DEPLOYMENT_TIER [env]
            staging: staging  →  production: production
  ▲ MEDIUM  env.LOG_LEVEL [env]
            staging: debug  →  production: warn
  ▲ MEDIUM  env.REQUEST_TIMEOUT_MS [env]
            staging: 5000  →  production: 3000
  ▲ MEDIUM  imageTag [image]
            staging: 1.36.1  →  production: 1.37.0
  ● LOW     resources.cpuLimit [resources]
            staging: 200m  →  production: 500m
  ● LOW     resources.memoryLimit [resources]
            staging: 128Mi  →  production: 256Mi
  ● LOW     resources.replicas [resources]
            staging: 1  →  production: 3

audit-worker (1 finding)
  ✖ HIGH    service [service]
            staging: <missing>  →  production: present

payments-service (5 findings)
  ✖ HIGH    env.DB_PASSWORD [env]
            staging: <missing>  →  production: [s****t]
  ▲ MEDIUM  env.MAX_RETRY_ATTEMPTS [env]
            staging: 3  →  production: 5
  ● LOW     resources.cpuLimit [resources]
            staging: 500m  →  production: 1
  ● LOW     resources.memoryLimit [resources]
            staging: 256Mi  →  production: 512Mi
  ● LOW     resources.replicas [resources]
            staging: 2  →  production: 4

Summary: 15 findings (4 high, 5 medium, 6 low)
```

*(Note: when `staging` and `production` contain literal secrets inside `Deployment.env` or `ConfigMap` data, treat `driftradar collect --out` JSON snapshots as sensitive artifacts and do not commit them to Git. Kubernetes `Secret` resource values are never stored in snapshots.)*

## Feature-Flag & Dependency Providers

Drift Radar's core diff engine stays pure while optional, zero-extra-dependency providers enrich `featureFlags` and `dependencies` (for both live Kubernetes scans and JSON snapshots):

- **Feature flags (`src/providers/feature-flags.ts`)**:
  - `launchdarkly`: reads LaunchDarkly REST API v2 (`/api/v2/flags/{projectKey}?env={env}`) using a read-only token from `LAUNCHDARKLY_API_KEY` (or `--flags-api-key-env`).
  - `unleash`: reads Unleash Admin API (`/api/admin/projects/{project}/features`) using a token from `UNLEASH_API_TOKEN` (or `--flags-api-key-env`) and `--flags-url`.
  - `file`: reads a local JSON file (per-service `{ "api-gateway": { "flag": true } }` or flat `{ "flag": true }`).
- **Dependency manifests (`src/providers/dependencies.ts`)**:
  - Automatically parses `package-lock.json` (preferred, direct deps only), `package.json`, `go.mod` (skips `// indirect`), and `requirements.txt` (skips comments, flags, and environment markers).

Tokens are **always** read from environment variables — never passed on the command line or included in error messages.

```bash
# Live Kubernetes scan enriched with feature flags and npm/Go manifests
node dist/cli.js scan \
  --staging-ns staging --production-ns production \
  --staging-flags sample-providers/flags-staging.json \
  --production-flags sample-providers/flags-production.json \
  --staging-deps-dir sample-providers/deps-staging \
  --production-deps-dir sample-providers/deps-production

# LaunchDarkly example (token read from env var)
export LAUNCHDARKLY_API_KEY="api-..."
node dist/cli.js scan \
  --staging-ns staging --production-ns production \
  --flags-provider launchdarkly --flags-project my-app
```

## GitHub Actions CI Integration

Drop this workflow into `.github/workflows/drift-radar.yml` to scan every pull request, post or update a summary comment, and fail the check when `high`-severity drift is detected:

```yaml
name: Drift Radar

on:
  pull_request:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

jobs:
  drift-scan:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Install and build Drift Radar
        run: |
          npm ci
          npm run build

      - name: Run drift scan
        id: scan
        continue-on-error: true
        run: |
          node dist/cli.js scan \
            --staging sample-configs/staging.json \
            --production sample-configs/production.json \
            --json \
            --out drift-report.json \
            --fail-on high > /dev/null
          echo "exit_code=$?" >> "$GITHUB_OUTPUT"

      - name: Comment summary on PR
        uses: actions/github-script@v7
        with:
          script: |
            const fs = require('node:fs');
            const report = JSON.parse(fs.readFileSync('drift-report.json', 'utf8'));
            const { total, high, medium, low } = report.summary;
            const status = high > 0 ? '❌ High-severity drift detected' : total > 0 ? '⚠️ Drift detected' : '✅ No drift detected';

            const marker = '<!-- drift-radar-comment -->';
            const topFindings = report.findings
              .filter((f) => f.severity === 'high')
              .slice(0, 10)
              .map((f) => `- **${f.service}** \`${f.field}\`: ${f.explanation}`)
              .join('\n');

            const body = [
              marker,
              `### Drift Radar — ${status}`,
              '',
              `| Total | High | Medium | Low |`,
              `| :---: | :---: | :---: | :---: |`,
              `| ${total} | ${high} | ${medium} | ${low} |`,
              topFindings ? `\n**High-severity findings:**\n${topFindings}` : '',
            ].join('\n');

            const { owner, repo } = context.repo;
            const issue_number = context.issue.number;
            const comments = await github.rest.issues.listComments({ owner, repo, issue_number });
            const existing = comments.data.find((c) => c.body && c.body.includes(marker));

            if (existing) {
              await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
            } else {
              await github.rest.issues.createComment({ owner, repo, issue_number, body });
            }

      - name: Enforce drift gate
        if: steps.scan.outputs.exit_code != '0'
        run: exit "${{ steps.scan.outputs.exit_code }}"
```

## Project Structure

```text
src/
  types.ts        # EnvironmentConfig, ServiceConfig, DriftFinding, DriftReport contracts
  redact.ts       # Sensitive env var key detection and value masking
  semver.ts       # Dependency-free semver comparator (none/patch/minor/major/unknown)
  diff.ts         # Pure diff engine and --fail-on threshold helpers (unchanged by K8s collector)
  report.ts       # Colorized terminal reporter (chalk) and JSON formatter
  cli.ts          # commander CLI entry point (scan + collect)
  k8s/
    types.ts      # Collector options, RBAC-scoped adapter interface, provider seams, error codes
    mapper.ts     # Pure K8s resource -> EnvironmentConfig mapper (zero I/O)
    collector.ts  # @kubernetes/client-node read-only adapter & error classifier
    index.ts      # Public barrel exports
  providers/
    feature-flags.ts  # LaunchDarkly, Unleash, and local JSON flag providers (built-in fetch)
    dependencies.ts   # package-lock.json, package.json, go.mod, requirements.txt parsers
    index.ts          # Public barrel exports
sample-providers/
  flags-staging.json / flags-production.json
  deps-staging/ / deps-production/
k8s-examples/
  staging.yaml    # Sample staging namespace manifests
  production.yaml # Sample production namespace manifests
RBAC.md           # Exact least-privilege Role/ClusterRole YAML & justifications
test/
  drift-radar.test.ts
  k8s-collector.test.ts
  providers.test.ts
```

## Roadmap

- [x] **Week 1–2 — Core CLI & Diff Engine**: `EnvironmentConfig` schema, secret redaction across all outputs, dependency-free semver comparator, pure diff engine, colorized terminal reporter, JSON/`--out`/`--fail-on` CLI gating, sample snapshots, unit tests, and GitHub Actions workflow.
- [x] **Week 3–4 — Read-Only Kubernetes Collector**: live collector (`src/k8s/`) using `@kubernetes/client-node` with least-privilege RBAC (`RBAC.md`), `driftradar collect`, live `driftradar scan --staging-ns / --production-ns` (single- and multi-cluster), `k8s-examples/` manifests, unit tests, and end-to-end validation against Docker Desktop Kubernetes — **zero changes** to `src/diff.ts`.
- [x] **Phase 3 — Third-Party Integrations**: pluggable LaunchDarkly, Unleash, and JSON file feature-flag providers plus `package-lock.json`, `package.json`, `go.mod`, and `requirements.txt` dependency manifest parsers (`src/providers/`) — zero new runtime dependencies and **zero changes** to `src/diff.ts`.
#    D R I F T - R A D A R 
 
 
