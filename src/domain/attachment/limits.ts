/**
 * Default cap for a PDF sent inline as a native document block. Users can
 * override it with `LYCWL_NATIVE_PDF_MAX_BYTES`; the path fallback always
 * remains available.
 */
export const DEFAULT_NATIVE_PDF_MAX_BYTES = 8 * 1024 * 1024;

export const NATIVE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_PATH_ATTACHMENT_BYTES = 256 * 1024 * 1024;
