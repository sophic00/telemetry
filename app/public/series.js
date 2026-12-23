/** Past this many days, daily columns get too thin to read, so the chart groups by week. */
export const MAX_DAILY_COLUMNS = 120;

function toDayNumber(isoDate) {
  return Math.round(Date.parse(`${isoDate}T00:00:00Z`) / 86_400_000);
}

function toIsoDate(dayNumber) {
  return new Date(dayNumber * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Turns sparse per-day, per-agent rows into evenly spaced columns.
 * Days with no activity are kept as zero so the time axis stays true to scale.
 */
export function buildColumns(rows, startDate, endDate) {
  const dates = rows.map((r) => r.localDate).sort();
  const first = startDate ?? dates[0];
  const last = endDate ?? dates[dates.length - 1];
  if (!first || !last || first > last) return { unit: "day", columns: [] };

  const start = toDayNumber(first);
  const end = toDayNumber(last);
  const size = end - start + 1 > MAX_DAILY_COLUMNS ? 7 : 1;
  // Whole weeks are counted back from the last day, so only the oldest column can be partial.
  const count = Math.ceil((end - start + 1) / size);
  const columns = Array.from({ length: count }, (_, i) => {
    const to = end - (count - 1 - i) * size;
    return { start: toIsoDate(Math.max(start, to - size + 1)), end: toIsoDate(to), byAgent: new Map() };
  });

  for (const row of rows) {
    const day = toDayNumber(row.localDate);
    if (day < start || day > end) continue;
    const column = columns[count - 1 - Math.floor((end - day) / size)];
    const sums = column.byAgent.get(row.agent) ?? {};
    for (const [key, value] of Object.entries(row)) {
      if (typeof value === "number") sums[key] = (sums[key] ?? 0) + value;
    }
    column.byAgent.set(row.agent, sums);
  }
  return { unit: size === 7 ? "week" : "day", columns };
}

/** Round axis ticks from 0 up to at least `max`. */
export function niceTicks(max, { target = 4, integer = false } = {}) {
  if (!(max > 0)) return [0, 1];
  const rough = max / target;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const multiple = [1, 2, 2.5, 5, 10].find((m) => m * magnitude >= rough * 0.999) ?? 10;
  let step = multiple * magnitude;
  if (integer) step = Math.max(1, Math.ceil(step));
  const ticks = [];
  const count = Math.ceil((max / step) * 0.9999);
  for (let i = 0; i <= count; i++) ticks.push(Number((i * step).toPrecision(12)));
  return ticks;
}
