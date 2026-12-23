export const TOKEN_UNITS = ["", "k", "M", "B", "T", "Q", "Qi", "Sx", "Sp", "Oc"];

export function fmtTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v === 0) return "0";

  const sign = v < 0 ? "-" : "";
  const abs = Math.abs(v);

  let unitIdx = 0;
  let scaled = abs;
  while (scaled >= 1_000 && unitIdx < TOKEN_UNITS.length - 1) {
    scaled /= 1_000;
    unitIdx++;
  }

  let decimals = unitIdx === 0 ? 0 : unitIdx === 1 ? 1 : 2;
  let rounded = Number(scaled.toFixed(decimals));

  if (rounded >= 1_000 && unitIdx < TOKEN_UNITS.length - 1) {
    unitIdx++;
    scaled = abs / 1_000 ** unitIdx;
    decimals = unitIdx === 1 ? 1 : 2;
    rounded = Number(scaled.toFixed(decimals));
  }

  if (rounded === 0) return "0";
  return `${sign}${String(rounded)}${TOKEN_UNITS[unitIdx]}`;
}

export function fmtInt(n) {
  return Math.round(Number(n) || 0).toLocaleString("en-US");
}

export function fmtCost(n) {
  const v = Number(n) || 0;
  if (v <= 0) return "$0";
  if (v < 0.01) return "<$0.01";
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtHours(ms) {
  const v = Number(ms) || 0;
  if (v <= 0) return "0";
  const mins = Math.round(v / 60_000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  return `${(v / 3_600_000).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}h`;
}

export function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "–";
  const v = Number(ms);
  if (v < 999.5) return `${Math.round(v)}ms`;
  if (v < 59_950) return `${(v / 1_000).toFixed(1)}s`;
  return `${(v / 60_000).toFixed(1)}m`;
}

export function fmtPct(ratio, decimals = 1) {
  return `${((Number(ratio) || 0) * 100).toFixed(decimals)}%`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "2026-12-09" -> "Dec 9", or "Wed, Dec 9" with a weekday. */
export function fmtDay(isoDate, { weekday = false } = {}) {
  const [y, m, d] = String(isoDate).split("-").map(Number);
  if (!y || !m || !d) return "";
  const label = `${MONTHS[m - 1]} ${d}`;
  return weekday ? `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}, ${label}` : label;
}
