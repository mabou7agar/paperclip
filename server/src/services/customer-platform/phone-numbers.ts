import type { CustomerDbCell } from "./sidecar-client.js";

/**
 * Phone number helpers shared by owner verification and result masking.
 * Kept free of database imports.
 */

/**
 * The country of an account's national-form numbers when neither the company
 * (platform connection `defaultCountryCode`) nor the instance
 * (`PAPERCLIP_CUSTOMER_DEFAULT_COUNTRY_CODE`) sets one. Kept at 966 so instances
 * configured before the setting existed behave exactly as before.
 */
export const FALLBACK_ACCOUNT_COUNTRY_CODE = "966";

/** @deprecated Use {@link defaultAccountCountryCode} (or {@link FALLBACK_ACCOUNT_COUNTRY_CODE}). */
export const DEFAULT_ACADEMY_COUNTRY_CODE = FALLBACK_ACCOUNT_COUNTRY_CODE;

/**
 * The instance-wide default country for national-form phone numbers:
 * `PAPERCLIP_CUSTOMER_DEFAULT_COUNTRY_CODE` (digits, optional leading + or 00)
 * when it is valid, else {@link FALLBACK_ACCOUNT_COUNTRY_CODE}. A company's own
 * `defaultCountryCode` always wins over this.
 */
export function defaultAccountCountryCode(env: Record<string, string | undefined> = process.env): string {
  return normalizeCountryCode(env.PAPERCLIP_CUSTOMER_DEFAULT_COUNTRY_CODE) ?? FALLBACK_ACCOUNT_COUNTRY_CODE;
}

/**
 * Calling codes used to split an international number into country code and
 * national number (longest prefix wins). Arab League countries first, then
 * other common origins. A number from a code not listed still matches a stored
 * number written in full international form.
 */
export const CALLING_CODES: readonly string[] = [
  "966", "971", "965", "973", "974", "968", "967", "962", "961", "963", "964", "970", "20", "212", "213", "216", "218", "249", "222", "252", "253", "269",
  "90", "98", "92", "91", "93", "880", "60", "62", "63", "44", "1", "49", "33", "39", "34", "31", "32", "41", "43", "46", "47", "45", "7", "61", "64",
  "27", "234", "254", "255", "256", "251", "86", "81", "82", "65", "66", "84", "55", "52",
];

const BY_LENGTH = [...CALLING_CODES].sort((a, b) => b.length - a.length);

export function normalizeCountryCode(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim().replace(/^\+|^00/, "") : typeof value === "number" ? String(value) : "";
  return /^[1-9]\d{0,3}$/.test(text) ? text : null;
}

/** A stored mobile reduced to digits, without a leading international "00". */
export function storedPhoneDigits(value: CustomerDbCell): string | null {
  if (value === null || value === undefined) return null;
  let digits = String(value).replace(/\D+/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  return digits.length >= 6 && digits.length <= 20 ? digits : null;
}

/** Country code and national number of an international number, or null when no listed code fits. */
export function splitInternational(digits: string): { countryCode: string; national: string } | null {
  const match = BY_LENGTH.find((code) => digits.startsWith(code) && digits.length - code.length >= 7);
  return match ? { countryCode: match, national: digits.slice(match.length) } : null;
}

/**
 * Whether a stored mobile is the sender's number. International forms (with
 * the country code, with or without a trunk 0) always compare. A national form
 * (no country code, with or without a trunk 0) is the sender's only when the
 * sender's country is the account's country, so a Saudi national number never
 * matches an Emirati sender with the same national digits.
 */
export function phonesMatch(senderDigits: string, stored: CustomerDbCell, accountCountryCode: string = defaultAccountCountryCode()): boolean {
  const storedDigits = storedPhoneDigits(stored);
  if (!storedDigits) return false;
  if (storedDigits === senderDigits) return true;
  const split = splitInternational(senderDigits);
  if (!split) return false;
  const { countryCode, national } = split;
  const nationalNoTrunk = national.replace(/^0+/, "");
  if ([`${countryCode}0${nationalNoTrunk}`, `${countryCode}${nationalNoTrunk}`].includes(storedDigits)) return true;
  if (countryCode !== accountCountryCode) return false;
  return [nationalNoTrunk, `0${nationalNoTrunk}`].includes(storedDigits);
}

/**
 * Codes used to recognise a bare international number (no +, 00 or 0) in free
 * text. One-digit codes are left out: 1 and 7 would mask epoch timestamps and
 * ids. Egypt needs its mobile prefix (201) so dates such as 2026... stay readable.
 */
const BARE_CODES = [...CALLING_CODES.filter((code) => code.length === 3), ...CALLING_CODES.filter((code) => code.length === 2 && code !== "20"), "201"]
  .sort((a, b) => b.length - a.length);

/** Whether 10-15 bare digits read as an international phone number (a known country code, at least 8 more digits). */
export function looksLikeBareInternationalPhone(digits: string): boolean {
  if (!/^\d{10,15}$/.test(digits)) return false;
  const code = BARE_CODES.find((candidate) => digits.startsWith(candidate));
  return Boolean(code) && digits.length - code!.length >= 8;
}
