const SENSITIVE_KEY_PATTERN =
  /(secret|token|password|api_key|private_key|credential|auth|cert|signing_key)/i;

const MASK_TOKEN = '****';
const MIN_LENGTH_FOR_EDGE_CHARS = 8;

/**
 * Returns true when an environment variable key looks sensitive and its value
 * must never be printed unmasked in any output mode.
 */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * Masks a sensitive string to show only its first two and last two characters
 * (e.g. `sk****90`). Short values (< 8 chars) are fully masked so the preview
 * never leaks the entire secret or most of it.
 */
export function maskSecretValue(value: string): string {
  if (value.length === 0) {
    return '';
  }
  if (value.length < MIN_LENGTH_FOR_EDGE_CHARS) {
    return MASK_TOKEN;
  }
  return `${value.slice(0, 2)}${MASK_TOKEN}${value.slice(-2)}`;
}

/**
 * Masks `value` when `key` matches the sensitive key pattern; otherwise returns
 * `value` unchanged.
 */
export function redactIfSensitive(key: string, value: string): string {
  return isSensitiveKey(key) ? maskSecretValue(value) : value;
}
