import type { ProviderCompletion } from "../../ports/model-provider.ts";

/**
 * Shared Provider response interpretation.
 *
 * Every protocol adapter maps HTTP status and transport outcomes the same way,
 * because the Runtime's retry policy depends on the *category*, not on the vendor.
 * Keeping this in one place stops four adapters from drifting into four different
 * opinions about what a 429 means.
 *
 * Categories, per C03/C05:
 * - authentication failure -> waiting for configuration, needs explicit resume;
 * - invalid response/request -> non-retryable failure;
 * - transient failure -> at most two retries under the attempt cap.
 */

export type TransportFailureCode =
  | "cancelled"
  | "connect_failed"
  | "tls_failed"
  | "timeout"
  | "response_too_large"
  | "request_too_large"
  | "invalid_endpoint"
  | "invalid_stream";

/**
 * Map a transport failure. TLS and connect failures are transient because they are
 * usually network conditions; a bad endpoint is not, because retrying a malformed
 * URL cannot help.
 */
export function transportFailure(code: TransportFailureCode): ProviderCompletion {
  if (code === "cancelled") return { kind: "cancelled", safeCode: "provider_cancelled" };
  if (code === "invalid_endpoint" || code === "request_too_large") {
    return { kind: "invalid_response", safeCode: `provider_${code}` };
  }
  if (code === "invalid_stream") {
    // A malformed SSE frame is a protocol error, not a transient network event.
    return { kind: "invalid_response", safeCode: "provider_invalid_stream" };
  }
  if (code === "response_too_large") {
    // A reply this large is a broken or hostile endpoint, not a slow one.
    return { kind: "invalid_response", safeCode: "provider_response_too_large" };
  }
  return { kind: "transient_failure", safeCode: `provider_${code}` };
}

/** Header-derived retry delay, clamped so a hostile value cannot stall a Run. */
export function parseRetryAfterMs(
  headers: Readonly<Record<string, string>>,
  maxMs = 60_000,
): number | undefined {
  const raw = headers["retry-after"];
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(Math.floor(seconds * 1000), maxMs);
}

/**
 * Classify a non-2xx status.
 *
 * `safeCode` names the category rather than echoing the vendor's message: free
 * text from a Provider is untrusted input and must not become a diagnostic code.
 */
export function classifyHttpStatus(
  status: number,
  headers: Readonly<Record<string, string>>,
  providerLabel: string,
): ProviderCompletion | null {
  if (status >= 200 && status < 300) return null;

  if (status === 401 || status === 403) {
    return { kind: "authentication_failure", safeCode: `${providerLabel}_unauthorized` };
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(headers);
    return {
      kind: "transient_failure",
      safeCode: `${providerLabel}_rate_limited`,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
  if (status >= 500) {
    return { kind: "transient_failure", safeCode: `${providerLabel}_server_error` };
  }
  if (status >= 300 && status < 400) {
    // Redirects are never followed on a credential-bearing request.
    return { kind: "invalid_response", safeCode: `${providerLabel}_unexpected_redirect` };
  }
  // Other 4xx: the request itself is wrong, so retrying sends the same wrong request.
  return { kind: "invalid_response", safeCode: `${providerLabel}_request_rejected` };
}

/**
 * Narrow 4xx rejection that names a media/attachment problem.
 *
 * Authentication, rate limiting, redirects, 5xx and transport failures are
 * classified before this helper, so only a request-level media error reaches it.
 * The body is untrusted, so the result contains no vendor text.
 */
export function classifyAttachmentRejection(
  status: number,
  bodyText: string,
  providerLabel: string,
): ProviderCompletion | null {
  if (status !== 400 && status !== 413 && status !== 415 && status !== 422) return null;
  const text = bodyText.toLowerCase();
  const mentionsMedia =
    /\b(image|images|document|documents|pdf|file|files|media|content[ _-]?type|attachment)\b/u.test(
      text,
    );
  const mentionsRejection =
    /\b(unsupported|not supported|invalid|cannot|can't|unable|reject|does not support|too (?:large|big)|(?:size|bytes?) limit|maximum (?:size|bytes?)|exceeds?)\b/u.test(
      text,
    );
  return mentionsMedia && mentionsRejection
    ? { kind: "invalid_response", safeCode: `${providerLabel}_attachment_rejected` }
    : null;
}

export type ParsedJson =
  | Readonly<{ ok: true; value: unknown }>
  | Readonly<{ ok: false; code: "not_json" }>;

export function parseJsonBody(bodyText: string): ParsedJson {
  try {
    return { ok: true, value: JSON.parse(bodyText) };
  } catch {
    return { ok: false, code: "not_json" };
  }
}

/** Read a required string field without trusting the payload shape. */
export function requireString(
  record: Record<string, unknown>,
  key: string,
): Readonly<{ ok: true; value: string }> | Readonly<{ ok: false }> {
  const value = record[key];
  return typeof value === "string" ? { ok: true, value } : { ok: false };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
