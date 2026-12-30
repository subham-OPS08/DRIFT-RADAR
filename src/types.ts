export type Severity = 'high' | 'medium' | 'low';

export type DriftCategory =
  | 'service'
  | 'image'
  | 'runtime'
  | 'env'
  | 'featureFlag'
  | 'dependency'
  | 'resources';

export interface RuntimeConfig {
  language: string;
  version: string;
}

export interface ResourceConfig {
  cpuLimit: string;
  memoryLimit: string;
  replicas: number;
}

export interface ServiceConfig {
  name: string;
  image: string;
  imageTag: string;
  runtime: RuntimeConfig;
  env: Record<string, string>;
  featureFlags: Record<string, boolean>;
  dependencies: Record<string, string>;
  resources: ResourceConfig;
}

export interface EnvironmentConfig {
  environment: string;
  generatedAt: string;
  services: ServiceConfig[];
}

export type DriftValue = string | number | boolean | null;

export interface DriftFinding {
  service: string;
  category: DriftCategory;
  field: string;
  stagingValue: DriftValue;
  productionValue: DriftValue;
  severity: Severity;
  explanation: string;
}

export interface DriftSummary {
  total: number;
  high: number;
  medium: number;
  low: number;
}

export interface DriftReport {
  stagingEnvironment: string;
  productionEnvironment: string;
  generatedAt: string;
  stagingGeneratedAt: string;
  productionGeneratedAt: string;
  findings: DriftFinding[];
  summary: DriftSummary;
}
