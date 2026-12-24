/**
 * Frontend sanitization and length limit validation for market question and description fields.
 * Prevents stored XSS attacks and ensures data conforms to smart contract bounds.
 */

export const MAX_TITLE_LEN = 160;
export const MAX_DESCRIPTION_LEN = 1000;
export const MAX_URL_LEN = 256;

const DANGEROUS_ELEMENTS =
  /<\s*(script|style|iframe|object|embed|template|noscript|svg|math)\b[\s\S]*?<\s*\/\s*\1\s*>/gi;
const HTML_TAG = /<[^>]*>/g;
const ANGLE_BRACKETS = /[<>]/g;
const DANGEROUS_SCHEMES = [
  /j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t\s*:/gi,
  /v\s*b\s*s\s*c\s*r\s*i\s*p\s*t\s*:/gi,
  /d\s*a\s*t\s*a\s*:/gi,
];

/**
 * Strip all HTML tags, script elements, and dangerous protocols from user-supplied strings.
 * Uses iterative sanitization so nested/malformed payloads cannot reassemble themselves.
 */
export function stripHtml(input: string): string {
  if (typeof input !== "string") return "";

  let output = input;
  let previous = "";
  while (output !== previous) {
    previous = output;
    output = output.replace(DANGEROUS_ELEMENTS, "");
    output = output.replace(HTML_TAG, "");
    output = output.replace(ANGLE_BRACKETS, "");
    for (const scheme of DANGEROUS_SCHEMES) {
      output = output.replace(scheme, "");
    }
  }
  return output;
}

/**
 * Sanitize text input: strips HTML tags, escapes dangerous characters, and trims whitespace.
 */
export function sanitizeInput(input: string): string {
  return stripHtml(input).trim();
}

/**
 * Validate that an external evidence URL is safe and well-formed.
 * Only HTTP and HTTPS protocols are accepted. Rejects javascript: or data: payloads.
 */
export function isValidMarketUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LEN) return false;

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validates market question/title field against contract limit (<= 160 chars).
 */
export function validateMarketQuestion(title: string): { valid: boolean; error?: string } {
  if (!title || typeof title !== "string" || title.trim().length === 0) {
    return { valid: false, error: "Question/title cannot be empty" };
  }
  const clean = sanitizeInput(title);
  if (clean.length === 0) {
    return { valid: false, error: "Question/title must contain valid text" };
  }
  if (clean.length > MAX_TITLE_LEN) {
    return { valid: false, error: `Question/title exceeds maximum limit of ${MAX_TITLE_LEN} characters` };
  }
  return { valid: true };
}

/**
 * Validates market description field against contract limit (<= 1000 chars).
 */
export function validateMarketDescription(description: string): { valid: boolean; error?: string } {
  if (typeof description !== "string") return { valid: true };
  const clean = sanitizeInput(description);
  if (clean.length > MAX_DESCRIPTION_LEN) {
    return { valid: false, error: `Description exceeds maximum limit of ${MAX_DESCRIPTION_LEN} characters` };
  }
  return { valid: true };
}
