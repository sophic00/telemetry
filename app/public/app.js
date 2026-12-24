import { fmtCost, fmtDay, fmtDuration, fmtHours, fmtInt, fmtPct, fmtTokens } from "./format.js";
import { buildColumns, niceTicks } from "./series.js";

const HOUR_MS = 3_600_000;
const TOKEN_KEY = "telemetry_dashboard_token";
const THEME_KEY = "telemetry_dashboard_theme";
const HIGH_ERROR_RATE = 0.05;

/** Fixed order: stacks, the share band, and colours never change with rank or filters. */
const AGENTS = [
  { key: "claude-code", label: "Claude Code" },
  { key: "pi", label: "Pi", darkFill: true },
  { key: "antigravity", label: "Antigravity" },
  { key: "opencode", label: "OpenCode", darkFill: true },
];

const METRICS = [
  {
    key: "costTotal",
    label: "Estimated cost",
    noun: "cost",
    format: fmtCost,
    axis: (v) => (v === 0 ? "$0" : v < 1 ? fmtCost(v) : `$${v.toLocaleString("en-US")}`),
    meta: (t) => `${fmtInt(t.llmCalls)} model calls`,
  },
  {
    key: "totalTokens",
    label: "Tokens",
    noun: "tokens",
    format: fmtTokens,
    axis: fmtTokens,
    integer: true,
    meta: (t) => `${fmtPct(t.cacheHitRate)} cache hits`,
  },
  {
    key: "activeMs",
    label: "Agent hours",
    noun: "agent hours",
    format: fmtHours,
    axis: (v) => (v === 0 ? "0" : v < HOUR_MS ? fmtHours(v) : `${Number((v / HOUR_MS).toFixed(1))}h`),
    axisUnit: HOUR_MS,
    meta: (t) => (t.uiWaitMs > 0 ? `${fmtHours(t.uiWaitMs)} of waiting excluded` : "Active time only"),
  },
  {
    key: "prompts",
    label: "Prompts",
    noun: "prompts",
    format: fmtInt,
    axis: fmtInt,
    integer: true,
    meta: (t) => `${fmtInt(t.sessions)} sessions`,
  },
  {
    key: "toolLeafCalls",
    label: "Tool calls",
    noun: "tool calls",
    format: fmtInt,
    axis: fmtInt,
    integer: true,
    meta: (t) => `${fmtPct(t.toolErrorRate)} failed`,
  },
];

const EMPTY_TOOLS = { rows: [], totals: { totalCalls: 0, leafCalls: 0, nestedCalls: 0, errors: 0, blocked: 0 } };

const state = {
  range: "30d",
  /** ISO date, used when range is "day". */
  day: null,
  agent: "all",
  project: "all",
  metric: "costTotal",
  chartAsTable: false,
  tab: "tools",
  token: sessionStorage.getItem(TOKEN_KEY) || "",
  summary: null,
  dailyByAgent: [],
  agents: [],
  projects: [],
  models: [],
  tools: EMPTY_TOOLS,
  sessions: [],
  sessionsLoadedKey: null,
  sort: {
    models: { key: "costTotal", dir: -1 },
    projects: { key: "costTotal", dir: -1 },
    tools: { key: "leafCalls", dir: -1 },
  },
  expanded: { models: false, projects: false, tools: false },
};

const $ = (id) => document.getElementById(id);

/** Builds an element. Strings become text nodes, so API values are never parsed as HTML. */
function h(tag, props = {}, ...children) {
  const el = tag.startsWith("svg:")
    ? document.createElementNS("http://www.w3.org/2000/svg", tag.slice(4))
    : document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (name === "vars") for (const [k, v] of Object.entries(value)) el.style.setProperty(k, v);
    else el.setAttribute(name, value === true ? "" : String(value));
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

function agentInfo(raw) {
  const key = String(raw || "pi").toLowerCase();
  const known = AGENTS.find((a) => a.key === key);
  return known
    ? { ...known, color: `var(--agent-${key})` }
    : { key, label: key, color: "var(--agent-other)" };
}

function inAgentOrder(keys) {
  const rank = (k) => {
    const i = AGENTS.findIndex((a) => a.key === k);
    return i === -1 ? AGENTS.length : i;
  };
  return [...keys].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function currentMetric() {
  return METRICS.find((m) => m.key === state.metric) ?? METRICS[0];
}

/* Theme */

const colorSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");

function isDarkTheme() {
  const theme = document.documentElement.dataset.theme;
  return theme ? theme === "dark" : colorSchemeQuery.matches;
}

function syncThemeUI() {
  const isDark = isDarkTheme();
  document.documentElement.toggleAttribute("data-dark", isDark);
  const btn = $("theme-toggle");
  btn.setAttribute("aria-pressed", String(isDark));
  btn.title = isDark ? "Switch to light mode" : "Switch to dark mode";
  document.querySelector('meta[name="theme-color"]').content = isDark ? "#101412" : "#eaf0eb";
}

/* Data */

async function apiGet(path) {
  const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
  const res = await fetch(path, { headers });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

function localToday() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

function queryString() {
  // The API's "today" range is any single day: the one given as endDate.
  const isDay = state.range === "day";
  const params = new URLSearchParams({ range: isDay ? "today" : state.range });
  if (state.range !== "all") params.set("endDate", isDay ? state.day : localToday());
  if (state.agent !== "all") params.set("agent", state.agent);
  if (state.project !== "all") params.set("project", state.project);
  return params.toString();
}

function showLock(hint) {
  $("lock").hidden = false;
  $("dashboard").hidden = true;
  $("filters").hidden = true;
  $("sync-status").textContent = "";
  $("auth-hint").textContent = hint;
  $("token-input").focus();
}

function showError(err, what) {
  if (err?.status === 401) {
    showLock(
      state.token
        ? "That token didn't work. Check it against the DASHBOARD_TOKEN secret on your Worker."
        : "This is the DASHBOARD_TOKEN secret set on your Worker.",
    );
    return;
  }
  const reason = err instanceof Error ? err.message : String(err);
  $("error-banner").textContent =
    err?.status === 429
      ? `Couldn't load ${what}: the database has used up its daily limit. Try again after it resets.`
      : `Couldn't load ${what} (${reason}). Select Refresh to try again.`;
  $("error-banner").hidden = false;
}

async function loadAll() {
  $("error-banner").hidden = true;
  $("dashboard").setAttribute("aria-busy", "true");
  const qs = queryString();
  try {
    const data = await apiGet(`/api/stats/dashboard?${qs}`);
    if (qs !== queryString()) return;

    state.summary = data.summary;
    state.dailyByAgent = data.dailyByAgent ?? [];
    state.agents = data.agents ?? [];
    state.projects = data.projects ?? [];
    state.models = data.models ?? [];
    state.tools = data.tools ?? EMPTY_TOOLS;
    state.sessions = [];
    state.sessionsLoadedKey = null;

    $("lock").hidden = true;
    $("filters").hidden = false;
    $("dashboard").hidden = false;
    renderAll();
    if (state.tab === "sessions") await loadSessions(qs);
  } catch (err) {
    if (qs === queryString()) showError(err, "your usage");
  } finally {
    if (qs === queryString()) $("dashboard").setAttribute("aria-busy", "false");
  }
}

async function loadSessions(qs) {
  try {
    const res = await apiGet(`/api/stats/sessions?${qs}&limit=30`);
    if (qs !== queryString()) return;
    state.sessions = res.sessions ?? [];
    state.sessionsLoadedKey = qs;
    renderDetail();
  } catch (err) {
    if (qs === queryString()) showError(err, "recent sessions");
  }
}

function setFilter(changes) {
  Object.assign(state, changes);
  state.expanded = { models: false, projects: false, tools: false };
  renderFilters();
  void loadAll();
}

function selectDay(day) {
  if (day === localToday()) setFilter({ range: "today" });
  else setFilter({ range: "day", day });
}

/* Header */

function lastEventText(ms) {
  if (!ms) return "Nothing synced yet";
  const minutes = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (minutes < 1) return "Last activity just now";
  if (minutes < 60) return `Last activity ${minutes}m ago`;
  if (minutes < 24 * 60) return `Last activity ${Math.round(minutes / 60)}h ago`;
  return `Last activity ${fmtWhen(ms)}`;
}

function fmtWhen(ms) {
  return new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function fillSelect(select, allLabel, values, labelOf, selected) {
  // Keep an active filter visible even if the server no longer lists it.
  const options = selected === "all" || values.includes(selected) ? values : [selected, ...values];
  select.replaceChildren(
    h("option", { value: "all" }, allLabel),
    ...options.map((v) => h("option", { value: v }, labelOf(v))),
  );
  select.value = selected;
}

function renderFilters() {
  document.querySelectorAll("[data-range]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.range === state.range));
  });
  const isDay = state.range === "day";
  const year = state.day?.slice(0, 4);
  $("day-btn").setAttribute("aria-pressed", String(isDay));
  $("day-btn").textContent = !isDay
    ? "Pick a day"
    : fmtDay(state.day) + (year === localToday().slice(0, 4) ? "" : `, ${year}`);
  $("day-btn").title = isDay ? "Pick another day" : "";
  const { availableAgents = [], availableProjects = [] } = state.summary ?? {};
  fillSelect($("agent-filter"), "All agents", inAgentOrder(availableAgents), (a) => agentInfo(a).label, state.agent);
  fillSelect($("project-filter"), "All projects", availableProjects, (p) => p, state.project);
}

/* Overview */

function renderRail() {
  const totals = state.summary.totals;
  const rail = $("metric-rail");
  const hadFocus = rail.contains(document.activeElement);
  rail.replaceChildren(
    ...METRICS.map((m) =>
      h(
        "button",
        {
          type: "button",
          class: "metric",
          "aria-pressed": String(m.key === state.metric),
          onclick: () => {
            state.metric = m.key;
            renderRail();
            renderOverview();
          },
        },
        h("span", { class: "metric-label" }, m.label),
        h("span", { class: "metric-value" }, m.format(totals[m.key])),
        h("span", { class: "metric-meta" }, m.meta(totals)),
      ),
    ),
  );
  if (hadFocus) rail.querySelector('[aria-pressed="true"]').focus();
}

function agentTotals() {
  const totals = new Map();
  for (const row of state.dailyByAgent) {
    const sums = totals.get(row.agent) ?? {};
    for (const m of METRICS) sums[m.key] = (sums[m.key] ?? 0) + (row[m.key] ?? 0);
    totals.set(row.agent, sums);
  }
  return totals;
}

function renderOverview() {
  const metric = currentMetric();
  const filter = state.summary.filter;
  const { unit, columns } = buildColumns(state.dailyByAgent, filter.startDate, filter.endDate);
  const totals = agentTotals();
  const agents = inAgentOrder(totals.keys());
  const sum = agents.reduce((acc, a) => acc + totals.get(a)[metric.key], 0);
  const single = columns.length <= 1;

  const title = single ? metric.label : `${metric.label} per ${unit}`;
  $("chart-title").textContent = agents.length > 1 ? `${title}, by agent` : title;
  $("chart-note").textContent =
    columns.length === 0
      ? ""
      : single
        ? fmtDay(columns[0].end, { weekday: true })
        : `${fmtDay(columns[0].start)} to ${fmtDay(columns.at(-1).end)}`;

  renderBand(metric, agents, totals, sum);

  const hasChart = !single && sum > 0;
  $("chart-view-btn").hidden = !hasChart;
  $("chart-view-btn").textContent = state.chartAsTable ? "Show as chart" : "Show as table";
  $("chart-table").hidden = !hasChart || !state.chartAsTable;
  $("chart").hidden = hasChart ? state.chartAsTable : sum > 0;
  if (!hasChart) {
    $("chart").replaceChildren(
      h(
        "p",
        { class: "empty" },
        state.dailyByAgent.length === 0
          ? "No activity in this range. Pick a longer range, or run an agent and sync."
          : `No ${metric.noun} recorded in this range.`,
      ),
    );
  } else if (state.chartAsTable) {
    renderChartTable(metric, agents, columns, unit);
  } else {
    renderChart(metric, agents, columns);
  }

  renderAgents(metric, totals, sum);
}

function renderBand(metric, agents, totals, sum) {
  const band = $("agent-band");
  const parts = agents
    .map((key) => ({ ...agentInfo(key), value: totals.get(key)[metric.key] }))
    .filter((p) => p.value > 0);
  band.hidden = parts.length === 0;
  const describe = (p) => `${p.label} ${metric.format(p.value)}, ${fmtPct(p.value / sum)}`;
  band.setAttribute("aria-label", `Share of ${metric.noun}: ${parts.map(describe).join("; ")}`);
  band.replaceChildren(
    ...parts.map((p) =>
      h(
        "div",
        {
          class: p.darkFill ? "band-part on-dark-fill" : "band-part",
          title: describe(p),
          vars: { "--agent": p.color, flex: `${p.value / sum} 1 0` },
        },
        h("span", { class: "band-name" }, p.label),
        h("span", { class: "band-share" }, fmtPct(p.value / sum, 0)),
      ),
    ),
  );
}

function columnLabel(column) {
  return column.start === column.end
    ? fmtDay(column.end, { weekday: true })
    : `${fmtDay(column.start)} to ${fmtDay(column.end)}`;
}

/** Column shape with a rounded top and a square foot. */
function columnPath(x, y, w, height, radius) {
  const r = Math.min(radius, w / 2, height);
  return `M${x} ${y + height}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + height}Z`;
}

function renderChart(metric, agents, columns) {
  const root = $("chart");
  const width = Math.max(280, Math.round(root.clientWidth));
  const narrow = width < 520;
  const height = narrow ? 210 : 270;
  const valueOf = (column, agent) => column.byAgent.get(agent)?.[metric.key] ?? 0;
  const sums = columns.map((c) => agents.reduce((acc, a) => acc + valueOf(c, a), 0));
  const unit = metric.axisUnit ?? 1;
  const ticks = niceTicks(Math.max(...sums) / unit, { integer: metric.integer }).map((t) => t * unit);
  const top = ticks.at(-1);

  const longestLabel = Math.max(...ticks.map((t) => metric.axis(t).length));
  const pad = { top: 22, right: 0, bottom: 26, left: 16 + longestLabel * 7 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const yOf = (v) => pad.top + plotH - (v / top) * plotH;

  const slot = plotW / columns.length;
  const barW = Math.max(2, Math.min(24, slot * 0.72));
  const peak = sums.indexOf(Math.max(...sums));

  const grid = ticks.flatMap((t, i) => [
    h("svg:line", { class: i === 0 ? "base-line" : "grid-line", x1: pad.left, x2: width, y1: yOf(t), y2: yOf(t) }),
    h("svg:text", { x: pad.left - 10, y: yOf(t) + 4, "text-anchor": "end" }, metric.axis(t)),
  ]);

  const labelEvery = Math.max(1, Math.ceil(64 / slot));
  const groups = columns.map((column, i) => {
    const center = pad.left + (i + 0.5) * slot;
    const parts = agents.filter((a) => valueOf(column, a) > 0);
    let base = 0;
    const bars = parts.map((agent, p) => {
      const from = yOf(base);
      base += valueOf(column, agent);
      const to = yOf(base);
      const isTop = p === parts.length - 1;
      const gap = !isTop && from - to > 4 ? 2 : 0;
      const barH = Math.max(1, from - to - gap);
      return h("svg:path", {
        d: columnPath(center - barW / 2, from - barH, barW, barH, isTop ? 4 : 0),
        vars: { fill: agentInfo(agent).color },
      });
    });
    const showLabel = (columns.length - 1 - i) % labelEvery === 0;
    const halfLabel = 20;
    const labelX = Math.min(width - halfLabel, Math.max(pad.left + halfLabel, center));
    return h(
      "svg:g",
      { class: "column" },
      h("svg:rect", { class: "column-hit", x: pad.left + i * slot, y: pad.top, width: slot, height: plotH }),
      bars,
      i === peak &&
        h(
          "svg:text",
          {
            class: "peak",
            x: Math.min(width - 28, Math.max(pad.left + 28, center)),
            y: yOf(sums[i]) - 7,
            "text-anchor": "middle",
          },
          metric.format(sums[i]),
        ),
      showLabel && h("svg:text", { x: labelX, y: height - 6, "text-anchor": "middle" }, fmtDay(column.end)),
    );
  });

  const tooltip = h("div", { class: "tooltip", hidden: true });
  const live = h("div", { class: "sr-only", "aria-live": "polite" });
  let active = -1;
  const canOpenDay = columns[0].start === columns[0].end && columns.at(-1).start === columns.at(-1).end;

  const hide = () => {
    groups[active]?.classList.remove("active");
    active = -1;
    tooltip.hidden = true;
  };
  const show = (i, announce = false) => {
    if (i === active) return;
    hide();
    active = i;
    groups[i].classList.add("active");
    const parts = agents.filter((a) => valueOf(columns[i], a) > 0).reverse();
    tooltip.replaceChildren(
      h("div", {}, columnLabel(columns[i])),
      h("div", { class: "tooltip-total" }, h("span", {}, "Total"), h("span", {}, metric.format(sums[i]))),
      ...parts.map((a) =>
        h(
          "div",
          { class: "tooltip-row", vars: { "--agent": agentInfo(a).color } },
          h("span", { class: "tooltip-key" }),
          h("span", {}, agentInfo(a).label),
          h("strong", {}, metric.format(valueOf(columns[i], a))),
        ),
      ),
      canOpenDay && parts.length > 0 ? h("div", { class: "tooltip-hint" }, "Click to open this day") : "",
    );
    tooltip.hidden = false;
    const center = pad.left + (i + 0.5) * slot;
    const w = tooltip.offsetWidth;
    const right = center + slot / 2 + 8;
    const left = right + w <= width ? right : Math.max(0, center - slot / 2 - 8 - w);
    tooltip.style.transform = `translate(${Math.round(left)}px, ${pad.top}px)`;
    if (announce) {
      live.textContent = [
        `${columnLabel(columns[i])}: ${metric.format(sums[i])}`,
        ...parts.map((a) => `${agentInfo(a).label} ${metric.format(valueOf(columns[i], a))}`),
      ].join(", ");
    }
  };

  const plot = h(
    "svg:svg",
    {
      viewBox: `0 0 ${width} ${height}`,
      height,
      class: canOpenDay ? "clickable" : null,
      tabindex: 0,
      role: "img",
      "aria-label": `${$("chart-title").textContent}. Highest: ${columnLabel(columns[peak])}, ${metric.format(sums[peak])}. Use the left and right arrow keys to read each column${canOpenDay ? ", and Enter to open that day" : ""}.`,
      onpointermove: (e) => {
        const x = ((e.clientX - plot.getBoundingClientRect().left) / plot.clientWidth) * width - pad.left;
        if (x < 0) hide();
        else show(Math.min(columns.length - 1, Math.floor(x / slot)));
      },
      onpointerleave: hide,
      // On touch, a tap reads the column instead of leaving the chart.
      onclick: (e) => {
        if (canOpenDay && active !== -1 && e.pointerType !== "touch") selectDay(columns[active].end);
      },
      onblur: hide,
      onkeydown: (e) => {
        const last = columns.length - 1;
        const from = active === -1 ? last : active;
        const next = {
          ArrowLeft: active === -1 ? last : Math.max(0, from - 1),
          ArrowRight: Math.min(last, from + 1),
          Home: 0,
          End: last,
        }[e.key];
        if (next !== undefined) {
          e.preventDefault();
          show(next, true);
        } else if (e.key === "Enter" && canOpenDay && active !== -1) selectDay(columns[active].end);
        else if (e.key === "Escape") hide();
      },
    },
    grid,
    groups,
  );

  root.replaceChildren(plot, tooltip, live);
}

/* Tables */

const isZero = (v) => v === 0 || v === null || v === undefined;

/**
 * columns: { key, label, format?, cell?, value?, minor?, text?, share?, bad? }
 * `share: true` marks columns that add up, so a row's gauge can show its part of the total.
 */
function renderTable(root, { columns, rows, chosen, gauge, rowColor, onSort, sortDir, emptyText }) {
  const valueOf = (row, col) => (col.value ? col.value(row) : row[col.key]);
  if (rows.length === 0) {
    root.replaceChildren(h("p", { class: "empty" }, emptyText));
    return;
  }

  const header = columns.map((col) => {
    const isChosen = col.key === chosen;
    return h(
      "th",
      {
        scope: "col",
        class: [col.minor && "minor", col.tight && "tight", col.text && "text"].filter(Boolean).join(" ") || null,
        "aria-sort": isChosen ? (sortDir === 1 ? "ascending" : "descending") : null,
      },
      onSort ? h("button", { type: "button", "data-sort": col.key, onclick: () => onSort(col) }, col.label) : col.label,
    );
  });

  const body = rows.map((row) =>
    h(
      "tr",
      {
        vars: {
          ...(gauge ? { "--share": String(gauge(row)) } : {}),
          ...(rowColor ? { "--agent": rowColor(row) } : {}),
        },
      },
      columns.map((col) => {
        const value = valueOf(row, col);
        const classes = [
          col.minor && "minor",
          col.tight && "tight",
          col.text && "text",
          col.format && isZero(value) && "zero",
          col.key === chosen && col.format && "chosen",
          col.bad?.(row) && "bad",
        ].filter(Boolean);
        return h("td", { class: classes.join(" ") || null }, col.cell ? col.cell(row) : col.format(value));
      }),
    ),
  );

  root.replaceChildren(h("table", {}, h("thead", {}, h("tr", {}, header)), h("tbody", {}, body)));
}

/** Sortable, length-limited table whose gauges follow the sorted column. */
function renderRanked(name, { columns, rows, limit, emptyText, note }) {
  const root = $(`${name}-table`) ?? $("detail-table");
  const sort = state.sort[name];
  const valueOf = (row, col) => (col.value ? col.value(row) : row[col.key]);
  const sortCol = columns.find((c) => c.key === sort.key);
  const gaugeCol = sortCol.share ? sortCol : columns.find((c) => c.share);
  const total = rows.reduce((acc, r) => acc + valueOf(r, gaugeCol), 0);

  const sorted = [...rows].sort((a, b) => {
    const x = valueOf(a, sortCol);
    const y = valueOf(b, sortCol);
    if (typeof x === "string") return x.localeCompare(y) * sort.dir;
    return ((x ?? -1) - (y ?? -1)) * sort.dir;
  });
  const visible = state.expanded[name] ? sorted : sorted.slice(0, limit);

  const rerender = () => renderRanked(name, { columns, rows, limit, emptyText, note });
  renderTable(root, {
    columns,
    rows: visible,
    chosen: sort.key,
    sortDir: sort.dir,
    gauge: total > 0 ? (row) => valueOf(row, gaugeCol) / total : null,
    emptyText,
    onSort: (col) => {
      state.sort[name] =
        sort.key === col.key ? { key: col.key, dir: -sort.dir } : { key: col.key, dir: col.format ? -1 : 1 };
      rerender();
      root.querySelector(`[data-sort="${col.key}"]`).focus();
    },
  });

  if (rows.length > limit) {
    root.append(
      h(
        "button",
        {
          type: "button",
          class: "text-btn more-btn",
          onclick: () => {
            state.expanded[name] = !state.expanded[name];
            rerender();
            root.querySelector(".more-btn").focus();
          },
        },
        state.expanded[name] ? "Show fewer" : `Show all ${fmtInt(rows.length)}`,
      ),
    );
  }
  note.textContent = total > 0 ? `Lines show share of ${gaugeCol.noun ?? gaugeCol.label.toLowerCase()}` : "";
}

function filterButton(kind, value, label) {
  const active = state[kind] === value;
  return h(
    "button",
    {
      type: "button",
      class: "row-name",
      title: active ? `Show all ${kind}s` : `Show only ${label}`,
      onclick: () => setFilter({ [kind]: active ? "all" : value }),
    },
    label,
  );
}

function agentTag(raw) {
  return h("span", { class: "swatch", vars: { "--agent": agentInfo(raw).color } });
}

function renderAgents(metric, totals, sum) {
  const rows = state.agents
    .filter((a) => totals.has(a.agent))
    .map((a) => ({ agent: a.agent, sessions: a.sessions, ...totals.get(a.agent) }))
    .sort((a, b) => b[metric.key] - a[metric.key]);
  $("agents-table").hidden = rows.length === 0;
  // Narrow screens drop minor columns, but never the one the chart is showing.
  const minor = (key) => key !== metric.key;
  renderTable($("agents-table"), {
    columns: [
      {
        key: "agent",
        label: "Agent",
        cell: (r) => [agentTag(r.agent), filterButton("agent", r.agent, agentInfo(r.agent).label)],
      },
      { key: "sessions", label: "Sessions, all time", format: fmtInt, minor: true },
      { key: "prompts", label: "Prompts", format: fmtInt, minor: minor("prompts") },
      { key: "toolLeafCalls", label: "Tool calls", format: fmtInt, minor: minor("toolLeafCalls") },
      // On phones, Prompts or Tool calls takes the place of Hours when chosen.
      { key: "activeMs", label: "Hours", format: fmtHours, tight: !minor("prompts") || !minor("toolLeafCalls") },
      { key: "totalTokens", label: "Tokens", format: fmtTokens },
      { key: "costTotal", label: "Cost", format: fmtCost },
    ],
    rows,
    chosen: metric.key,
    gauge: sum > 0 ? (r) => r[metric.key] / sum : null,
    rowColor: (r) => agentInfo(r.agent).color,
    emptyText: "",
  });
}

function renderChartTable(metric, agents, columns, unit) {
  renderTable($("chart-table"), {
    columns: [
      { key: "label", label: unit === "week" ? "Week" : "Day", cell: columnLabel },
      ...agents.map((a) => ({
        key: a,
        label: agentInfo(a).label,
        format: metric.format,
        value: (c) => c.byAgent.get(a)?.[metric.key] ?? 0,
      })),
      agents.length > 1 && {
        key: "total",
        label: "Total",
        format: metric.format,
        value: (c) => agents.reduce((acc, a) => acc + (c.byAgent.get(a)?.[metric.key] ?? 0), 0),
      },
    ].filter(Boolean),
    rows: [...columns].reverse(),
    emptyText: "",
  });
}

function renderModels() {
  renderRanked("models", {
    rows: state.models,
    limit: 8,
    note: $("models-note"),
    emptyText: "No model calls in this range.",
    columns: [
      {
        key: "modelId",
        label: "Model, thinking level",
        cell: (m) => [
          h("div", { class: "row-name" }, m.modelId),
          h("div", { class: "row-sub wrap" }, `${m.provider}: ${thinkingText(m)}`),
        ],
      },
      { key: "calls", label: "Calls", format: fmtInt, share: true, minor: true },
      { key: "reasoningTokens", label: "Reasoning", noun: "reasoning tokens", format: fmtTokens, share: true, minor: true },
      { key: "totalTokens", label: "Tokens", format: fmtTokens, share: true },
      { key: "costTotal", label: "Cost", format: fmtCost, share: true },
    ],
  });
}

function thinkingText(model) {
  const levels = model.thinkingBreakdown ?? [];
  if (levels.length <= 1) return levels[0]?.thinkingLevel ?? "default";
  return levels
    .map((b) => {
      const share = model.calls > 0 ? b.calls / model.calls : 0;
      return `${b.thinkingLevel}\u00a0${share > 0 && share < 0.005 ? "<1%" : fmtPct(share, 0)}`;
    })
    .join(", ");
}

function renderProjects() {
  renderRanked("projects", {
    // The API returns every known project; ones with nothing in this range are only noise.
    rows: state.projects.filter((p) => p.prompts > 0 || p.totalTokens > 0 || p.activeMs > 0 || p.costTotal > 0),
    limit: 8,
    note: $("projects-note"),
    emptyText: "No projects in this range.",
    columns: [
      {
        key: "name",
        label: "Project",
        cell: (p) => [
          filterButton("project", p.name, p.name),
          h(
            "div",
            { class: "row-sub wrap" },
            `${fmtInt(p.sessions)} session${p.sessions === 1 ? "" : "s"} all time` +
              (p.machineCount > 1 ? `, ${fmtInt(p.machineCount)} machines` : ""),
          ),
        ],
      },
      { key: "prompts", label: "Prompts", format: fmtInt, share: true, minor: true },
      { key: "activeMs", label: "Hours", format: fmtHours, share: true, minor: true },
      { key: "totalTokens", label: "Tokens", format: fmtTokens, share: true },
      { key: "costTotal", label: "Cost", format: fmtCost, share: true },
    ],
  });
}

function renderTools() {
  const errorRate = (r) => (r.totalCalls > 0 ? r.errors / r.totalCalls : 0);
  renderRanked("tools", {
    rows: state.tools.rows,
    limit: 10,
    note: $("detail-note"),
    emptyText: "No tool calls in this range.",
    columns: [
      { key: "toolName", label: "Tool", cell: (r) => h("span", { class: "row-name" }, r.toolName) },
      { key: "leafCalls", label: "Calls", format: fmtInt, share: true },
      { key: "nestedCalls", label: "Nested", noun: "nested calls", format: fmtInt, share: true, minor: true },
      { key: "blocked", label: "Blocked", noun: "blocked calls", format: fmtInt, share: true, minor: true },
      { key: "errors", label: "Errors", format: fmtInt, share: true, minor: true },
      { key: "errorRate", label: "Error rate", format: fmtPct, value: errorRate, bad: (r) => errorRate(r) >= HIGH_ERROR_RATE },
      { key: "avgDurationMs", label: "Average time", format: fmtDuration },
    ],
  });
}

function renderSessions() {
  const loaded = state.sessionsLoadedKey === queryString();
  $("detail-note").textContent =
    loaded && state.sessions.length > 0 ? `${fmtInt(state.sessions.length)} most recent` : "";
  renderTable($("detail-table"), {
    rows: state.sessions,
    emptyText: loaded ? "No sessions in this range." : "Loading recent sessions…",
    columns: [
      {
        key: "project",
        label: "Project",
        cell: (s) => [
          h("div", { class: "row-name" }, s.projectName),
          h("div", { class: "row-sub" }, [s.sessionName, s.gitBranch].filter(Boolean).join(", ") || s.id.slice(0, 12)),
        ],
      },
      { key: "agent", label: "Agent", text: true, cell: (s) => [agentTag(s.agent), agentInfo(s.agent).label] },
      { key: "mode", label: "Mode", text: true, minor: true, cell: (s) => (s.isSubagent ? `${s.mode}, subagent` : s.mode) },
      { key: "startedAtMs", label: "Started", minor: true, cell: (s) => fmtWhen(s.startedAtMs) },
      { key: "prompts", label: "Prompts", format: fmtInt, minor: true },
      { key: "activeMs", label: "Hours", format: fmtHours, minor: true },
      { key: "totalTokens", label: "Tokens", format: fmtTokens },
      { key: "costTotal", label: "Cost", format: fmtCost },
    ],
  });
}

function renderDetail() {
  document.querySelectorAll("[data-tab]").forEach((btn) => {
    const selected = btn.dataset.tab === state.tab;
    btn.setAttribute("aria-selected", String(selected));
    btn.tabIndex = selected ? 0 : -1;
  });
  $("detail-table").setAttribute("aria-labelledby", `tab-${state.tab}`);
  if (state.tab === "tools") renderTools();
  else renderSessions();
}

function renderAll() {
  $("sync-status").textContent = lastEventText(state.summary.totals.lastEventMs);
  renderFilters();
  renderRail();
  renderOverview();
  renderModels();
  renderProjects();
  renderDetail();
}

/* Events */

function selectTab(tab) {
  state.tab = tab;
  renderDetail();
  const qs = queryString();
  if (tab === "sessions" && state.sessionsLoadedKey !== qs) void loadSessions(qs);
}

document.querySelectorAll("[data-range]").forEach((btn) => {
  btn.addEventListener("click", () => setFilter({ range: btn.dataset.range }));
});

$("day-btn").addEventListener("click", () => {
  const input = $("day-input");
  input.max = localToday();
  input.value = state.range === "day" ? state.day : "";
  input.showPicker();
});

$("day-input").addEventListener("change", (e) => {
  if (e.target.value) selectDay(e.target.value);
  else if (state.range === "day") setFilter({ range: "30d" });
});

document.querySelectorAll("[data-tab]").forEach((btn) => {
  btn.addEventListener("click", () => selectTab(btn.dataset.tab));
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    selectTab(state.tab === "tools" ? "sessions" : "tools");
    $(`tab-${state.tab}`).focus();
  });
});

$("agent-filter").addEventListener("change", (e) => setFilter({ agent: e.target.value }));
$("project-filter").addEventListener("change", (e) => setFilter({ project: e.target.value }));
$("refresh-btn").addEventListener("click", () => void loadAll());

$("chart-view-btn").addEventListener("click", () => {
  state.chartAsTable = !state.chartAsTable;
  renderOverview();
});

$("auth-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const value = $("token-input").value.trim();
  if (!value) return;
  state.token = value;
  sessionStorage.setItem(TOKEN_KEY, value);
  void loadAll();
});

let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.summary && !$("dashboard").hidden) renderOverview();
  }, 120);
});

$("theme-toggle").addEventListener("click", () => {
  const next = isDarkTheme() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {}
  syncThemeUI();
});

colorSchemeQuery.addEventListener("change", syncThemeUI);

syncThemeUI();
renderFilters();
void loadAll();
