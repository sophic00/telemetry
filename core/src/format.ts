export const TOKEN_UNITS = ["", "k", "M", "B", "T", "Q", "Qi", "Sx", "Sp", "Oc"] as const;

export function fmtTokens(n: number | null | undefined): string {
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
