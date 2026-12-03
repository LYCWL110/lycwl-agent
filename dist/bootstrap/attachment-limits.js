import { DEFAULT_NATIVE_PDF_MAX_BYTES } from "../domain/attachment/limits.js";
import { DEFAULT_ATTACHMENT_TTL_MS } from "./attachment-store.js";
/**
 * Managed-copy quota, retention and native PDF limit.
 *
 * Bad or missing values fall back to the defaults instead of failing the
 * launch: these are convenience knobs, not configuration that must be valid.
 */
export function attachmentLimitsFromEnvironment(env) {
    const quota = Number(env["LYCWL_ATTACHMENT_QUOTA_BYTES"]);
    const ttlDays = Number(env["LYCWL_ATTACHMENT_TTL_DAYS"]);
    const nativePdf = Number(env["LYCWL_NATIVE_PDF_MAX_BYTES"]);
    return {
        ...(Number.isSafeInteger(quota) && quota > 0 ? { quotaBytes: quota } : {}),
        ttlMs: Number.isSafeInteger(ttlDays) && ttlDays > 0
            ? ttlDays * 24 * 60 * 60 * 1000
            : DEFAULT_ATTACHMENT_TTL_MS,
        nativePdfMaxBytes: Number.isSafeInteger(nativePdf) && nativePdf > 0 ? nativePdf : DEFAULT_NATIVE_PDF_MAX_BYTES,
    };
}
