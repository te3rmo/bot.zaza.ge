import { D } from "@/lib/trading/math";

function group(fixed: string): string {
  const [whole = "0", fraction] = fixed.split(".");
  const sign = whole.startsWith("-") ? "-" : "";
  const digits = sign ? whole.slice(1) : whole;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return fraction === undefined ? `${sign}${grouped}` : `${sign}${grouped}.${fraction}`;
}

export function formatAmount(value: string | null | undefined, decimals = 2): string {
  if (value === null || value === undefined) return "—";
  return group(new D(value).toFixed(decimals));
}

export function formatBtc(value: string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return new D(value).toFixed(8);
}

/** Fraction (0.0123) -> "+1.23%". */
export function formatPercent(fraction: string | null | undefined, signed = true): string {
  if (fraction === null || fraction === undefined) return "უცნობია";
  const percent = new D(fraction).mul(100);
  const text = percent.toFixed(2);
  return `${signed && percent.gt(0) ? "+" : ""}${text}%`;
}

/** Signed money amount: "+12.34" / "-0.50" / "0.00". */
export function formatSigned(value: string | null | undefined, decimals = 2): string {
  if (value === null || value === undefined) return "უცნობია";
  const amount = new D(new D(value).toFixed(decimals));
  return `${amount.gt(0) ? "+" : ""}${formatAmount(amount.toFixed(decimals), decimals)}`;
}

export function trend(fraction: string | null | undefined): "up" | "down" | "flat" {
  if (fraction === null || fraction === undefined) return "flat";
  const value = new D(fraction);
  return value.gt(0) ? "up" : value.lt(0) ? "down" : "flat";
}
