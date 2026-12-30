#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Command } from 'commander';
import { diffEnvironments, shouldFailReport } from './diff.js';
import { collectKubernetesEnvironment } from './k8s/index.js';
import { formatJsonReport, formatTerminalReport } from './report.js';
import type {
  EnvironmentConfig,
  ResourceConfig,
  RuntimeConfig,
  ServiceConfig,
  Severity,
} from './types.js';

const VALID_SEVERITIES: readonly Severity[] = ['high', 'medium', 'low'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertString(
  obj: Record<string, unknown>,
  field: string,
  context: string,
): string {
  const value = obj[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${context}.${field} must be a non-empty string`);
  }
  return value;
}

function assertStringRecord(
  value: unknown,
  context: string,
): Record<string, string> {
  if (!isPlainObject(value)) {
    throw new Error(`${context} must be an object mapping strings to strings`);
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') {
      throw new Error(`${context}.${k} must be a string`);
    }
    result[k] = v;
  }
  return result;
}

function assertBooleanRecord(
  value: unknown,
  context: string,
): Record<string, boolean> {
  if (!isPlainObject(value)) {
    throw new Error(`${context} must be an object mapping strings to booleans`);
  }
  const result: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'boolean') {
      throw new Error(`${context}.${k} must be a boolean`);
    }
    result[k] = v;
  }
  return result;
}

function parseRuntime(value: unknown, context: string): RuntimeConfig {
  if (!isPlainObject(value)) {
    throw new Error(`${context} must be an object with language and version`);
  }
  return {
    language: assertString(value, 'language', context),
    version: assertString(value, 'version', context),
  };
}

function parseResources(value: unknown, context: string): ResourceConfig {
  if (!isPlainObject(value)) {
    throw new Error(
      `${context} must be an object with cpuLimit, memoryLimit, and replicas`,
    );
  }
  const replicas = value['replicas'];
  if (
    typeof replicas !== 'number' ||
    !Number.isInteger(replicas) ||
    replicas < 0
  ) {
    throw new Error(`${context}.replicas must be a non-negative integer`);
  }
  return {
    cpuLimit: assertString(value, 'cpuLimit', context),
    memoryLimit: assertString(value, 'memoryLimit', context),
    replicas,
  };
}

function parseService(value: unknown, context: string): ServiceConfig {
  if (!isPlainObject(value)) {
    throw new Error(`${context} must be an object`);
  }
  return {
    name: assertString(value, 'name', context),
    image: assertString(value, 'image', context),
    imageTag: assertString(value, 'imageTag', context),
    runtime: parseRuntime(value['runtime'], `${context}.runtime`),
    env: assertStringRecord(value['env'], `${context}.env`),
    featureFlags: assertBooleanRecord(
      value['featureFlags'],
      `${context}.featureFlags`,
    ),
    dependencies: assertStringRecord(
      value['dependencies'],
      `${context}.dependencies`,
    ),
    resources: parseResources(value['resources'], `${context}.resources`),
  };
}

function parseEnvironmentConfig(
  raw: unknown,
  filePath: string,
): EnvironmentConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`${filePath}: root value must be a JSON object`);
  }
  const servicesRaw = raw['services'];
  if (!Array.isArray(servicesRaw)) {
    throw new Error(`${filePath}: services must be an array`);
  }
  return {
    environment: assertString(raw, 'environment', filePath),
    generatedAt: assertString(raw, 'generatedAt', filePath),
    services: servicesRaw.map((item, index) =>
      parseService(item, `${filePath}: services[${index}]`),
    ),
  };
}

async function loadConfig(filePath: string): Promise<EnvironmentConfig> {
  const absolutePath = resolve(filePath);
  let content: string;
  try {
    content = await readFile(absolutePath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read config file "${filePath}": ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in "${filePath}": ${message}`);
  }

  return parseEnvironmentConfig(parsed, filePath);
}

function parseFailOn(value: string): Severity {
  const normalized = value.trim().toLowerCase();
  if ((VALID_SEVERITIES as readonly string[]).includes(normalized)) {
    return normalized as Severity;
  }
  throw new Error(
    `Invalid --fail-on value "${value}". Expected one of: ${VALID_SEVERITIES.join(', ')}.`,
  );
}

interface ScanOptions {
  staging?: string;
  production?: string;
  stagingNs?: string;
  productionNs?: string;
  stagingContext?: string;
  productionContext?: string;
  kubeconfig?: string;
  json: boolean;
  out?: string;
  failOn: string;
}

interface CollectOptions {
  namespace: string;
  environment?: string;
  context?: string;
  kubeconfig?: string;
  out?: string;
}

const program = new Command();

program
  .name('driftradar')
  .description(
    'Detect configuration drift between staging and production environments before it causes an outage.',
  )
  .version('0.1.0');

program
  .command('collect')
  .description(
    'Collect a read-only EnvironmentConfig JSON snapshot from a live Kubernetes namespace',
  )
  .requiredOption('--namespace <ns>', 'Kubernetes namespace to inspect')
  .option(
    '--environment <name>',
    'Environment label written to the snapshot (defaults to --namespace)',
  )
  .option('--context <ctx>', 'Optional kubeconfig context name')
  .option('--kubeconfig <path>', 'Optional explicit kubeconfig file path')
  .option('--out <path>', 'Write JSON snapshot to a file instead of stdout only')
  .action(async (options: CollectOptions) => {
    try {
      const snapshot = await collectKubernetesEnvironment({
        namespace: options.namespace,
        environment: options.environment,
        context: options.context,
        kubeconfigPath: options.kubeconfig,
        onWarning: (msg) => {
          process.stderr.write(`Warning: ${msg}\n`);
        },
      });

      const output = JSON.stringify(snapshot, null, 2);
      process.stdout.write(`${output}\n`);

      if (options.out) {
        const outPath = resolve(options.out);
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, `${output}\n`, 'utf8');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error: ${message}\n`);
      process.exitCode = 2;
    }
  });

program
  .command('scan')
  .description(
    'Compare staging and production configs from JSON snapshots or live Kubernetes namespaces',
  )
  .option('--staging <path>', 'Path to staging config JSON file')
  .option('--production <path>', 'Path to production config JSON file')
  .option('--staging-ns <ns>', 'Staging Kubernetes namespace (live read-only scan)')
  .option(
    '--production-ns <ns>',
    'Production Kubernetes namespace (live read-only scan)',
  )
  .option('--staging-context <ctx>', 'Optional kubeconfig context for staging')
  .option(
    '--production-context <ctx>',
    'Optional kubeconfig context for production',
  )
  .option('--kubeconfig <path>', 'Optional explicit kubeconfig file path')
  .option('--json', 'Output machine-readable JSON instead of text', false)
  .option('--out <path>', 'Also write the report to a file (ANSI-free for text)')
  .option(
    '--fail-on <severity>',
    'Exit non-zero if findings meet or exceed severity (high|medium|low)',
    'high',
  )
  .action(async (options: ScanOptions) => {
    try {
      const failOn = parseFailOn(options.failOn);
      const hasFiles = Boolean(options.staging || options.production);
      const hasNamespaces = Boolean(options.stagingNs || options.productionNs);

      if (hasFiles && hasNamespaces) {
        throw new Error(
          'Specify either JSON files (--staging/--production) or Kubernetes namespaces (--staging-ns/--production-ns), not both.',
        );
      }

      let staging: EnvironmentConfig;
      let production: EnvironmentConfig;

      if (hasNamespaces) {
        if (!options.stagingNs || !options.productionNs) {
          throw new Error(
            'Both --staging-ns and --production-ns are required for live Kubernetes scans.',
          );
        }
        const warn = (msg: string): void => {
          process.stderr.write(`Warning: ${msg}\n`);
        };
        [staging, production] = await Promise.all([
          collectKubernetesEnvironment({
            namespace: options.stagingNs,
            environment: options.stagingNs,
            context: options.stagingContext,
            kubeconfigPath: options.kubeconfig,
            onWarning: warn,
          }),
          collectKubernetesEnvironment({
            namespace: options.productionNs,
            environment: options.productionNs,
            context: options.productionContext,
            kubeconfigPath: options.kubeconfig,
            onWarning: warn,
          }),
        ]);
      } else if (options.staging && options.production) {
        [staging, production] = await Promise.all([
          loadConfig(options.staging),
          loadConfig(options.production),
        ]);
      } else {
        throw new Error(
          'Provide either --staging <path> --production <path> or --staging-ns <ns> --production-ns <ns>.',
        );
      }

      const report = diffEnvironments(staging, production);
      const stdoutOutput = options.json
        ? formatJsonReport(report)
        : formatTerminalReport(report, { color: true });

      process.stdout.write(`${stdoutOutput}\n`);

      if (options.out) {
        const outPath = resolve(options.out);
        await mkdir(dirname(outPath), { recursive: true });
        const fileOutput = options.json
          ? stdoutOutput
          : formatTerminalReport(report, { color: false });
        await writeFile(outPath, `${fileOutput}\n`, 'utf8');
      }

      if (shouldFailReport(report, failOn)) {
        process.exitCode = 1;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error: ${message}\n`);
      process.exitCode = 2;
    }
  });

await program.parseAsync(process.argv);
