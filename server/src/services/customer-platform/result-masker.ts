import type { CustomerDbCell } from "./sidecar-client.js";
import { looksLikeBareInternationalPhone } from "./phone-numbers.js";

/**
 * Masks customer data in query results before a model sees them. Identifiers,
 * statuses, amounts and timestamps stay readable; columns whose name marks
 * personal or secret data are masked whole, and email addresses, phone
 * numbers and tokens are masked wherever they appear.
 */
const SENSITIVE_COLUMN = /(?:^|_)(?:e?mail|phone|mobile|msisdn|whatsapp|address|street|password|passwd|secret|token|api_?key|app_?id|client_?key|client_?secret|private_?key|otp|cvv|card_number|iban|account_number|national_?id|passport|ssn|ip_address|user_agent|birth_?date|dob|latitude|longitude|remember_token|credentials?)(?:_|$)/i;

/** Person names; a record's own name (academy_name, course_name) stays readable. */
const PERSON_NAMES = new Set([
  "name", "first_name", "last_name", "full_name", "middle_name", "user_name", "username", "display_name", "customer_name",
  "contact_name", "student_name", "trainer_name", "holder_name", "card_holder",
  "en_name", "ar_name", "name_en", "name_ar", "nickname", "father_name", "mother_name", "guardian_name", "parent_name",
]);

export function isSensitiveColumn(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return PERSON_NAMES.has(lower) || SENSITIVE_COLUMN.test(lower);
}

/** Values that are contact data or bearer tokens wherever they appear. */
export function maskValue(value: string): string {
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g, "[token]")
    .replace(/\b(?:sk|pk|rk|ghp|gho|xox[bpas])[-_][A-Za-z0-9_-]{16,}\b/g, "[token]")
    // Only phone-shaped numbers: a leading +, 00 or 0 and 9-14 more digits.
    .replace(/(?<![\w.-])(?:\+|00|0)\d(?:[\s-]?\d){8,13}(?![\w.-])/gu, "[phone]")
    // Bare international numbers (10-15 digits, no prefix) that start with a known country code.
    .replace(/(?<![\w.+-])\d{10,15}(?![\w.-])/gu, (digits) => (looksLikeBareInternationalPhone(digits) ? "[phone]" : digits));
}

export interface MaskedResult {
  columns: string[];
  rows: CustomerDbCell[][];
  maskedColumns: string[];
}

export function maskResult(
  result: { columns: string[]; rows: CustomerDbCell[][] },
  unmaskedColumns: readonly string[] = [],
): MaskedResult {
  const allowed = new Set(unmaskedColumns.map((c) => c.toLowerCase()));
  const masked = new Set<number>();
  result.columns.forEach((column, index) => {
    if (!allowed.has(column.toLowerCase()) && isSensitiveColumn(column)) masked.add(index);
  });
  const rows = result.rows.map((row) =>
    row.map((cell, index) => {
      if (allowed.has(String(result.columns[index] ?? "").toLowerCase())) return cell;
      if (masked.has(index)) return cell === null || cell === "" ? cell : "[masked]";
      return typeof cell === "string" ? maskValue(cell) : cell;
    }),
  );
  return { columns: result.columns, rows, maskedColumns: [...masked].map((i) => result.columns[i]!) };
}
