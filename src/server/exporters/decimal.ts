const INT128_MASK = (1n << 128n) - 1n;
const INT128_MAX = (1n << 127n) - 1n;
const INT128_MIN = -(1n << 127n);

/**
 * Parse a decimal value (string, number, or bigint) at a fixed `scale` into
 * a 4-word little-endian two's-complement `Uint32Array` for Apache Arrow `Decimal(..., 128)`.
 */
export function parseDecimalToInt128Words(
  raw: unknown,
  scale: number
): Uint32Array | null {
  if (raw === null || raw === undefined) return null;

  let text: string;
  if (typeof raw === "string") {
    text = raw.trim();
  } else if (typeof raw === "bigint") {
    text = raw.toString();
  } else if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new Error(`Non-finite numeric value for Decimal: ${raw}`);
    }
    text = String(raw);
  } else {
    text = String(raw).trim();
  }

  if (!text) return null;

  const match = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(
    text
  );
  if (!match) {
    throw new Error(`Invalid decimal literal "${text}"`);
  }

  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? match[4] ?? "";
  const exp = match[5] ? Number.parseInt(match[5], 10) : 0;

  let digits = `${intPart}${fracPart}`.replace(/^0+/, "") || "0";
  let shift = scale - fracPart.length + exp;

  let scaled: bigint;
  if (shift >= 0) {
    scaled = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    const absShift = -shift;
    const divisor = 10n ** BigInt(absShift);
    const num = BigInt(digits);
    const quot = num / divisor;
    const rem = num % divisor;
    // Round half away from zero if input had more fractional digits than schema scale.
    scaled = rem * 2n >= divisor ? quot + 1n : quot;
  }

  const signed = sign * scaled;
  if (signed < INT128_MIN || signed > INT128_MAX) {
    throw new Error(`Decimal value "${text}" overflows 128-bit integer at scale ${scale}`);
  }

  let twos = signed < 0n ? (1n << 128n) + signed : signed;
  twos &= INT128_MASK;

  const words = new Uint32Array(4);
  for (let i = 0; i < 4; i++) {
    words[i] = Number(twos & 0xffff_ffffn);
    twos >>= 32n;
  }
  return words;
}

const MS_PER_DAY = 86_400_000;

/**
 * Parse a SQL DATE value (`YYYY-MM-DD`, ISO string, or `Date`) to whole days
 * since 1970-01-01 UTC.
 */
export function parseDateToDays(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;

  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    const utcMidnight = Date.UTC(
      raw.getUTCFullYear(),
      raw.getUTCMonth(),
      raw.getUTCDate()
    );
    return Math.trunc(utcMidnight / MS_PER_DAY);
  }

  const text = String(raw).trim();
  if (!text) return null;

  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (match) {
    const year = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10) - 1;
    const day = Number.parseInt(match[3], 10);
    return Math.trunc(Date.UTC(year, month, day) / MS_PER_DAY);
  }

  const parsedMs = Date.parse(text);
  if (Number.isNaN(parsedMs)) {
    throw new Error(`Invalid DATE literal "${text}"`);
  }
  return Math.floor(parsedMs / MS_PER_DAY);
}

/**
 * Parse a SQL DATETIME / TIMESTAMP value into UTC microseconds since Unix epoch (`bigint`).
 */
export function parseTimestampToMicros(raw: unknown): bigint | null {
  if (raw === null || raw === undefined) return null;

  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (Number.isNaN(ms)) return null;
    return BigInt(ms) * 1000n;
  }

  const text = String(raw).trim();
  if (!text) return null;

  const match =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)?$/i.exec(
      text
    );
  if (match) {
    const year = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10) - 1;
    const day = Number.parseInt(match[3], 10);
    const hour = Number.parseInt(match[4], 10);
    const min = Number.parseInt(match[5], 10);
    const sec = Number.parseInt(match[6], 10);
    const fracRaw = (match[7] ?? "").slice(0, 6).padEnd(6, "0");
    const micros = BigInt(fracRaw || "0");

    let utcMs = Date.UTC(year, month, day, hour, min, sec);
    const tz = match[8];
    if (tz && tz.toUpperCase() !== "Z") {
      const tzMatch = /^([+-])(\d{2})(?::?(\d{2})(?::?(\d{2}))?)?$/.exec(tz);
      if (tzMatch) {
        const tzSign = tzMatch[1] === "-" ? -1 : 1;
        const offsetSec =
          tzSign *
          (Number.parseInt(tzMatch[2], 10) * 3600 +
            Number.parseInt(tzMatch[3] ?? "0", 10) * 60 +
            Number.parseInt(tzMatch[4] ?? "0", 10));
        utcMs -= offsetSec * 1000;
      }
    }
    return BigInt(utcMs) * 1000n + micros;
  }

  const parsedMs = Date.parse(text);
  if (Number.isNaN(parsedMs)) {
    throw new Error(`Invalid TIMESTAMP literal "${text}"`);
  }
  return BigInt(parsedMs) * 1000n;
}
