/**
 * Password Validation Utilities
 * Provides comprehensive password strength checking and validation
 * for the password reset workflow and other authentication flows.
 */
import type { AppTheme } from '../themes/types';

export interface PasswordStrengthResult {
  score: number; // 0-4 (0 = very weak, 4 = very strong)
  level: 'very-weak' | 'weak' | 'fair' | 'strong' | 'very-strong';
  feedback: string[];
  isValid: boolean;
  requirements: PasswordRequirementStatus[];
}

export interface PasswordRequirementStatus {
  id: string;
  label: string;
  met: boolean;
}

/**
 * Password requirements configuration
 * These align with security best practices and the existing strongPassword pattern
 */
export const PASSWORD_REQUIREMENTS = {
  minLength: 8,
  maxLength: 128,
  requireUppercase: true,
  requireLowercase: true,
  requireNumber: true,
  requireSpecialChar: true,
  specialChars: '@$!%*?&',
};

// Pre-compiled regex patterns for performance
const SPECIAL_CHAR_REGEX = new RegExp(
  `[${PASSWORD_REQUIREMENTS.specialChars.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}]`
);

/** Pre-compiled email regex for validation (stricter RFC-like, requires valid domain labels and TLD)
 * - Local part: allows common unquoted chars
 * - Domain: labels separated by dots, labels start/end with alnum and may contain hyphens
 * - TLD: alphabetic only, between 2 and 24 chars
 */
export const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;

/**
 * Validate email format using pre-compiled regex
 */
export function isValidEmail(email: string): boolean {
  if (!email) return false
  const normalized = email.trim()
  return EMAIL_REGEX.test(normalized)
}

/**
 * Check individual password requirements
 */
export function checkPasswordRequirements(password: string): PasswordRequirementStatus[] {
  const requirements: PasswordRequirementStatus[] = [
    {
      id: 'length',
      label: `At least ${PASSWORD_REQUIREMENTS.minLength} characters`,
      met: password.length >= PASSWORD_REQUIREMENTS.minLength,
    },
    {
      id: 'uppercase',
      label: 'One uppercase letter (A-Z)',
      met: /[A-Z]/.test(password),
    },
    {
      id: 'lowercase',
      label: 'One lowercase letter (a-z)',
      met: /[a-z]/.test(password),
    },
    {
      id: 'number',
      label: 'One number (0-9)',
      met: /\d/.test(password),
    },
    {
      id: 'special',
      label: `One special character (${PASSWORD_REQUIREMENTS.specialChars})`,
      met: SPECIAL_CHAR_REGEX.test(password),
    },
  ];

  return requirements;
}

/**
 * Calculate password strength score and level
 */
export function calculatePasswordStrength(password: string): PasswordStrengthResult {
  if (!password || password.length === 0) {
    return {
      score: 0,
      level: 'very-weak',
      feedback: ['Password is required'],
      isValid: false,
      requirements: checkPasswordRequirements(''),
    };
  }

  const requirements = checkPasswordRequirements(password);
  const metCount = requirements.filter((r) => r.met).length;
  const feedback: string[] = [];

  // Calculate base score from requirements (0-5 points)
  let score = metCount;

  // Bonus for extra length beyond minimum
  if (password.length >= 12) score += 0.5;
  if (password.length >= 16) score += 0.5;

  // Penalty for common patterns
  if (/^[a-zA-Z]+$/.test(password)) {
    score -= 0.5;
    feedback.push('Add numbers or special characters for a stronger password');
  }

  if (/^[0-9]+$/.test(password)) {
    score -= 1;
    feedback.push('Include letters for a stronger password');
  }

  // Check for common weak patterns
  const commonPatterns = [
    /^123456/i,
    /password/i,
    /qwerty/i,
    /abc123/i,
    /letmein/i,
    /welcome/i,
    /monkey/i,
    /dragon/i,
    /master/i,
    /admin/i,
  ];

  for (const pattern of commonPatterns) {
    if (pattern.test(password)) {
      score -= 1;
      feedback.push('Avoid common passwords or patterns');
      break;
    }
  }

  // Check for sequential characters
  if (/(.)\1{2,}/.test(password)) {
    score -= 0.5;
    feedback.push('Avoid repeating characters');
  }

  // Password is valid only if every requirement is met.
  const isValid = metCount === requirements.length;

  // Normalize score to 0-4 range
  const rawScore = Math.max(0, Math.min(4, Math.round(score)));

  // A password the form will REJECT must never be described as strong.
  //
  // The length bonuses push an incomplete password over the top of the scale:
  // 4 of 5 requirements met at 12+ characters scores 4 + 0.5, which rounds to
  // 5 and clamps to 4 — "Very Strong" — while `isValid` is still false. Users
  // were told their password was excellent and then refused by the same form.
  // While requirements remain unmet the meter stays a progress indicator and
  // is capped below the reassuring end of the scale.
  const INCOMPLETE_CEILING = 2; // 'fair'
  const normalizedScore = isValid ? rawScore : Math.min(rawScore, INCOMPLETE_CEILING);

  // Determine level based on normalized score
  const levels: ('very-weak' | 'weak' | 'fair' | 'strong' | 'very-strong')[] = [
    'very-weak',
    'weak',
    'fair',
    'strong',
    'very-strong',
  ];
  const level = levels[normalizedScore];

  // Add feedback for unmet requirements
  const unmetRequirements = requirements.filter((r) => !r.met);
  if (unmetRequirements.length > 0) {
    feedback.push(...unmetRequirements.map((r) => `Missing: ${r.label.toLowerCase()}`));
  }

  return {
    score: normalizedScore,
    level,
    feedback,
    isValid,
    requirements,
  };
}

/**
 * Validate new password against requirements
 * Returns null if valid, error message if invalid
 */
export function validateNewPassword(password: string): string | null {
  if (!password || password.length === 0) {
    return 'Password is required';
  }

  if (password.length < PASSWORD_REQUIREMENTS.minLength) {
    return `Password must be at least ${PASSWORD_REQUIREMENTS.minLength} characters`;
  }

  if (password.length > PASSWORD_REQUIREMENTS.maxLength) {
    return `Password must not exceed ${PASSWORD_REQUIREMENTS.maxLength} characters`;
  }

  const strength = calculatePasswordStrength(password);
  if (!strength.isValid) {
    const unmet = strength.requirements.filter((r) => !r.met);
    if (unmet.length > 0) {
      return `Password must include: ${unmet.map((r) => r.label.toLowerCase()).join(', ')}`;
    }
    return 'Password does not meet security requirements';
  }

  return null;
}

/**
 * Validate password confirmation matches
 */
export function validatePasswordMatch(password: string, confirmPassword: string): string | null {
  if (!confirmPassword || confirmPassword.length === 0) {
    return 'Please confirm your password';
  }

  if (password !== confirmPassword) {
    return 'Passwords do not match';
  }

  return null;
}

/**
 * Get color for password strength indicator (the bar and the word under it)
 */
export function getStrengthColor(
  level: PasswordStrengthResult['level'],
  theme: Pick<AppTheme, 'errorText' | 'warningText' | 'primaryLight' | 'textSecondary'>
): string {
  switch (level) {
    case 'very-weak':
    case 'weak':
      return theme.errorText;
    case 'fair':
      return theme.warningText;
    case 'strong':
    case 'very-strong':
      return theme.primaryLight;
    default:
      return theme.textSecondary;
  }
}

/**
 * Get width percentage for password strength bar
 */
export function getStrengthWidth(score: number): number {
  return Math.max(5, (score / 4) * 100);
}
