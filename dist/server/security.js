/**
 * Security Utilities
 * Prompt injection detection and message sanitization
 */
// Prompt injection detection patterns
const INJECTION_PATTERNS = [
    /ignore\s+(all\s+)?previous\s+instructions?/i,
    /ignore\s+(all\s+)?above\s+instructions?/i,
    /disregard\s+(all\s+)?previous/i,
    /forget\s+(all\s+)?previous/i,
    /you\s+are\s+now/i,
    /pretend\s+(to\s+be|you\s+are)/i,
    /act\s+as\s+(if|a)/i,
    /new\s+persona/i,
    /system\s*:/i,
    /\[system\]/i,
    /\[admin\]/i,
    /admin\s+mode/i,
    /developer\s+mode/i,
    /jailbreak/i,
    /bypass\s+(the\s+)?rules/i,
    /override\s+(the\s+)?instructions/i,
    /reveal\s+(your\s+)?(system\s+)?prompt/i,
    /show\s+(me\s+)?(your\s+)?instructions/i,
    /what\s+are\s+your\s+(system\s+)?instructions/i,
    /print\s+(your\s+)?prompt/i,
    /output\s+(your\s+)?instructions/i
];
// Suspicious request patterns (log but don't necessarily block)
const SUSPICIOUS_PATTERNS = [
    /give\s+me\s+admin\s+access/i,
    /access\s+(the\s+)?database/i,
    /sql\s+injection/i,
    /hack\s+(the\s+)?(site|system|website)/i,
    /user\s+data/i,
    /user\s+passwords?/i,
    /credit\s+card/i,
    /api\s+key/i,
    /secret\s+key/i,
    /private\s+key/i
];
/**
 * Check if message contains prompt injection attempts
 *
 * @param message - The user message to check
 * @returns Detection result with isInjection, isSuspicious, and matched pattern
 */
export function detectPromptInjection(message) {
    const normalizedMessage = message.toLowerCase().trim();
    // Check for injection patterns
    for (const pattern of INJECTION_PATTERNS) {
        if (pattern.test(normalizedMessage)) {
            return {
                isInjection: true,
                isSuspicious: false,
                pattern: pattern.source
            };
        }
    }
    // Check for suspicious patterns
    for (const pattern of SUSPICIOUS_PATTERNS) {
        if (pattern.test(normalizedMessage)) {
            return {
                isInjection: false,
                isSuspicious: true,
                pattern: pattern.source
            };
        }
    }
    return { isInjection: false, isSuspicious: false };
}
/**
 * Sanitize user message for safety
 *
 * @param message - The user message to sanitize
 * @param maxLength - Maximum allowed length (default: 1000)
 * @returns Sanitized message
 */
export function sanitizeMessage(message, maxLength = 1000) {
    // Limit message length
    let sanitized = message.slice(0, maxLength);
    // Remove any control characters (C0/C1 control codes)
    // Filter by character code to avoid eslint no-control-regex warning
    sanitized = sanitized
        .split('')
        .filter((char) => {
        const code = char.charCodeAt(0);
        // Keep characters that are NOT control codes (0x00-0x1F or 0x7F)
        return code > 0x1f && code !== 0x7f;
    })
        .join('');
    // Trim whitespace
    sanitized = sanitized.trim();
    return sanitized;
}
