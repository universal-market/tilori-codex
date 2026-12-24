export const PLUGIN_VERSION = "0.7.0";

export class TiloriError extends Error {
  readonly code: string;
  readonly terminal: boolean;

  constructor(code: string, message?: string, options?: { terminal?: boolean }) {
    super(message ?? code);
    this.name = "TiloriError";
    this.code = code;
    this.terminal = options?.terminal ?? false;
  }
}

export function requireThat(condition: unknown, code: string, message?: string, terminal = false): asserts condition {
  if (!condition) throw new TiloriError(code, message, { terminal });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertUuid(value: unknown, code = "INVALID_UUID"): asserts value is string {
  requireThat(typeof value === "string" && UUID_RE.test(value), code, `Expected UUID (${code})`);
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function errorCode(err: unknown): string {
  if (err instanceof TiloriError) return err.code;
  if (err && typeof err === "object" && typeof (err as any).code === "string") return (err as any).code;
  return "INTERNAL_ERROR";
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function redactSecret(text: string, secret?: string): string {
  if (!secret || secret.length < 8) return text;
  return text.replaceAll(secret, "[REDACTED]");
}

/** Strips ASCII/C1 control characters and Unicode bidi override characters from log/notice output. */
export function sanitizeLogText(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
}
