const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

export function currencyMinorDigits(currencyCode: string): number {
  const upper = currencyCode.toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(upper)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(upper)) return 3;
  return 2;
}

export function parseDecimalToMinorUnits(value: string | number, currencyCode: string): number {
  const digits = currencyMinorDigits(currencyCode);
  const raw = typeof value === "number" ? value.toFixed(digits) : value.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) {
    throw new Error(`Invalid decimal money amount: '${value}'`);
  }
  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const [wholePart, fracPart = ""] = unsigned.split(".");
  const padded = (fracPart + "0".repeat(digits)).slice(0, digits);
  const scale = 10 ** digits;
  const minor = Number(wholePart) * scale + (digits > 0 ? Number(padded) : 0);
  return negative ? -minor : minor;
}

/**
 * Formats integer minor units as Shopify Storefront's BigDecimal string representation:
 * e.g. 2500 USD -> "25.0", 2550 USD -> "25.5", 2599 USD -> "25.99", 500 JPY -> "500.0".
 */
export function formatStorefrontAmount(minorUnits: number, currencyCode: string): string {
  if (!Number.isInteger(minorUnits)) {
    throw new Error(`Money minor units must be an integer, received ${minorUnits}`);
  }
  const digits = currencyMinorDigits(currencyCode);
  const negative = minorUnits < 0;
  const abs = Math.abs(minorUnits);

  if (digits === 0) {
    return `${negative ? "-" : ""}${abs}.0`;
  }

  const scale = 10 ** digits;
  const whole = Math.floor(abs / scale);
  const frac = String(abs % scale).padStart(digits, "0");
  const trimmedFrac = frac.replace(/0+$/, "") || "0";
  return `${negative ? "-" : ""}${whole}.${trimmedFrac}`;
}

export function formatAdminAmount(minorUnits: number, currencyCode: string): string {
  if (!Number.isInteger(minorUnits)) {
    throw new Error(`Money minor units must be an integer, received ${minorUnits}`);
  }
  const digits = currencyMinorDigits(currencyCode);
  const negative = minorUnits < 0;
  const abs = Math.abs(minorUnits);
  if (digits === 0) return `${negative ? "-" : ""}${abs}`;
  const scale = 10 ** digits;
  const whole = Math.floor(abs / scale);
  const frac = String(abs % scale).padStart(digits, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

export interface MoneyV2 {
  amount: string;
  currencyCode: string;
}

export function moneyV2(minorUnits: number, currencyCode: string): MoneyV2 {
  const code = currencyCode.toUpperCase();
  return {
    amount: formatStorefrontAmount(minorUnits, code),
    currencyCode: code,
  };
}
