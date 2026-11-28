const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bsb_(secret|publishable)_[A-Za-z0-9_-]+/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
];

/** Strips anything that looks like a credential and bounds the length. */
export function sanitizeMessage(input: unknown, maxLength = 300): string {
  let text = typeof input === "string" ? input : input instanceof Error ? input.message : "Unknown error";
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, "[redacted]");
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}
