export interface PauseInterval {
  startMs: number;
  endMs: number;
}

export interface DailyRunSlice {
  localDate: string;
  activeMs: number;
  uiWaitMs: number;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Format a UTC epoch timestamp as YYYY-MM-DD in the local timezone. */
export function toLocalDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function nextLocalMidnightMs(ms: number): number {
  const d = new Date(ms);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  return next.getTime();
}

export function getDateRange(
  period: "today" | "week" | "month",
  nowMs = Date.now(),
): { startDate: string; endDate: string; label: string } {
  const endDate = toLocalDate(nowMs);
  if (period === "today") {
    return { startDate: endDate, endDate, label: `Today (${endDate})` };
  }
  const daysBack = period === "week" ? 6 : 29;
  const d = new Date(nowMs);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack, 12, 0, 0, 0);
  const startDate = toLocalDate(start.getTime());
  return {
    startDate,
    endDate,
    label: period === "week" ? `Last 7 days (${startDate} .. ${endDate})` : `Last 30 days (${startDate} .. ${endDate})`,
  };
}

function mergeIntervals(intervals: PauseInterval[], minMs: number, maxMs: number): PauseInterval[] {
  const clamped = intervals
    .map((i) => ({
      startMs: Math.max(minMs, Math.min(maxMs, i.startMs)),
      endMs: Math.max(minMs, Math.min(maxMs, i.endMs)),
    }))
    .filter((i) => i.endMs > i.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  const merged: PauseInterval[] = [];
  for (const item of clamped) {
    const prev = merged[merged.length - 1];
    if (prev && item.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, item.endMs);
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

/**
 * Split a run `[startedAtMs, endedAtMs]` at local midnight boundaries and exclude UI wait time.
 * If exact `pauses` intervals are supplied, overlap is computed per day; otherwise `fallbackUiWaitMs`
 * is allocated proportionally across segments (used for crash recovery).
 */
export function splitRunAcrossMidnights(
  startedAtMs: number,
  endedAtMs: number,
  pauses?: PauseInterval[],
  fallbackUiWaitMs = 0,
): DailyRunSlice[] {
  const safeStart = Math.max(0, Math.round(startedAtMs));
  const safeEnd = Math.max(safeStart, Math.round(endedAtMs));

  if (safeEnd === safeStart) {
    return [{ localDate: toLocalDate(safeStart), activeMs: 0, uiWaitMs: 0 }];
  }

  const segments: Array<{ localDate: string; startMs: number; endMs: number }> = [];
  let cursor = safeStart;
  while (cursor < safeEnd) {
    const boundary = nextLocalMidnightMs(cursor);
    const segEnd = Math.min(safeEnd, boundary);
    segments.push({
      localDate: toLocalDate(cursor),
      startMs: cursor,
      endMs: segEnd,
    });
    cursor = segEnd;
  }

  if (pauses && pauses.length > 0) {
    const mergedPauses = mergeIntervals(pauses, safeStart, safeEnd);
    return segments.map((seg) => {
      const spanMs = seg.endMs - seg.startMs;
      let uiWaitMs = 0;
      for (const pause of mergedPauses) {
        const overlapStart = Math.max(seg.startMs, pause.startMs);
        const overlapEnd = Math.min(seg.endMs, pause.endMs);
        if (overlapEnd > overlapStart) {
          uiWaitMs += overlapEnd - overlapStart;
        }
      }
      return {
        localDate: seg.localDate,
        activeMs: spanMs - uiWaitMs,
        uiWaitMs,
      };
    });
  }

  const totalSpanMs = safeEnd - safeStart;
  const totalWait = Math.min(totalSpanMs, Math.max(0, Math.round(fallbackUiWaitMs)));
  let remainingWait = totalWait;

  return segments.map((seg, idx) => {
    const spanMs = seg.endMs - seg.startMs;
    let segWait = 0;
    if (totalWait > 0) {
      if (idx === segments.length - 1) {
        segWait = Math.min(spanMs, remainingWait);
      } else {
        segWait = Math.min(spanMs, Math.round((totalWait * spanMs) / totalSpanMs));
        remainingWait = Math.max(0, remainingWait - segWait);
      }
    }
    return {
      localDate: seg.localDate,
      activeMs: spanMs - segWait,
      uiWaitMs: segWait,
    };
  });
}
