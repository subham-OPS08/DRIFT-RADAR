import chalk, { Chalk, type ChalkInstance } from 'chalk';
import type {
  DriftFinding,
  DriftReport,
  DriftValue,
  Severity,
} from './types.js';

export interface ReportFormatOptions {
  /** Set `false` to disable ANSI escape codes (e.g. when writing to a file). */
  color?: boolean;
}

function createChalk(color: boolean): ChalkInstance {
  return color ? chalk : new Chalk({ level: 0 });
}

function formatSeverityBadge(severity: Severity, c: ChalkInstance): string {
  switch (severity) {
    case 'high':
      return c.red.bold('✖ HIGH  ');
    case 'medium':
      return c.yellow.bold('▲ MEDIUM');
    case 'low':
      return c.cyan.bold('● LOW   ');
  }
}

function formatValue(
  value: DriftValue,
  finding: DriftFinding,
  c: ChalkInstance,
): string {
  if (value === null) {
    return c.dim('<missing>');
  }
  if (finding.category === 'featureFlag' && typeof value === 'boolean') {
    return value ? 'ON' : 'OFF';
  }
  return String(value);
}

function groupByService(
  findings: readonly DriftFinding[],
): Map<string, DriftFinding[]> {
  const grouped = new Map<string, DriftFinding[]>();
  for (const finding of findings) {
    const existing = grouped.get(finding.service);
    if (existing) {
      existing.push(finding);
    } else {
      grouped.set(finding.service, [finding]);
    }
  }
  return grouped;
}

/**
 * Formats a `DriftReport` as a human-readable report grouped by service.
 */
export function formatTerminalReport(
  report: DriftReport,
  options: ReportFormatOptions = {},
): string {
  const c = createChalk(options.color ?? true);
  const lines: string[] = [];

  lines.push(c.bold('Drift Radar Report'));
  lines.push(
    c.dim(
      `Comparing ${report.stagingEnvironment} (${report.stagingGeneratedAt}) → ${report.productionEnvironment} (${report.productionGeneratedAt})`,
    ),
  );
  lines.push('');

  if (report.findings.length === 0) {
    lines.push(
      c.green.bold(
        '✔ No drift detected — staging and production configurations match.',
      ),
    );
    lines.push('');
    lines.push(
      `Summary: ${c.green('0 findings')} (0 high, 0 medium, 0 low)`,
    );
    return lines.join('\n');
  }

  const grouped = groupByService(report.findings);
  for (const [serviceName, serviceFindings] of grouped) {
    lines.push(
      `${c.bold.underline(serviceName)} ${c.dim(`(${serviceFindings.length} finding${serviceFindings.length === 1 ? '' : 's'})`)}`,
    );

    for (const finding of serviceFindings) {
      const badge = formatSeverityBadge(finding.severity, c);
      const stagingText = formatValue(finding.stagingValue, finding, c);
      const prodText = formatValue(finding.productionValue, finding, c);
      lines.push(`  ${badge}  ${c.bold(finding.field)} ${c.dim(`[${finding.category}]`)}`);
      lines.push(
        `            ${c.dim('staging:')} ${stagingText}  ${c.dim('→')}  ${c.dim('production:')} ${prodText}`,
      );
      lines.push(`            ${c.dim(finding.explanation)}`);
    }
    lines.push('');
  }

  const { total, high, medium, low } = report.summary;
  const highPart = high > 0 ? c.red.bold(`${high} high`) : c.dim('0 high');
  const medPart =
    medium > 0 ? c.yellow.bold(`${medium} medium`) : c.dim('0 medium');
  const lowPart = low > 0 ? c.cyan.bold(`${low} low`) : c.dim('0 low');

  lines.push(
    `Summary: ${c.bold(`${total} finding${total === 1 ? '' : 's'}`)} (${highPart}, ${medPart}, ${lowPart})`,
  );

  return lines.join('\n');
}

/**
 * Formats a `DriftReport` as pretty-printed JSON. Secrets are already masked
 * inside the report by the diff engine.
 */
export function formatJsonReport(report: DriftReport): string {
  return JSON.stringify(report, null, 2);
}
