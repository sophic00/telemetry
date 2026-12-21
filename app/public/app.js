const state = {
  range: "30d",
  agent: "all",
  project: "all",
  metric: "costTotal",
  tab: "tools",
  token: sessionStorage.getItem("telemetry_dashboard_token") || "",
  summary: null,
  agents: [],
  projects: [],
  models: [],
  tools: { rows: [], totals: { totalCalls: 0, leafCalls: 0, nestedCalls: 0, errors: 0, blocked: 0 } },
  sessions: [],
  sessionsLoadedKey: null,
};

const AGENT_LABELS = {
  pi: "Pi",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};

function fmtAgentName(raw) {
  const key = String(raw || "pi").toLowerCase();
  return AGENT_LABELS[key] || key;
}

function agentBadgeClass(raw) {
  const key = String(raw || "pi").toLowerCase();
  if (key === "pi" || key === "claude-code" || key === "antigravity" || key === "opencode") {
    return `badge badge-agent-${key}`;
  }
  return "badge";
}

const colorSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");

function isDarkTheme() {
  const theme = document.documentElement.dataset.theme;
  return theme ? theme === "dark" : colorSchemeQuery.matches;
}

function syncThemeUI() {
  const isDark = isDarkTheme();
  const btn = document.getElementById("theme-toggle");
  btn.setAttribute("aria-pressed", isDark ? "true" : "false");
  btn.title = isDark ? "Switch to light mode" : "Switch to dark mode";
  document.querySelector('meta[name="theme-color"]').content = isDark ? "#0d1218" : "#f3f5f7";
}

const METRIC_META = {
  costTotal: { label: "Cost", color: "var(--accent-amber)", format: fmtCost },
  totalTokens: { label: "Tokens", color: "var(--accent-cobalt)", format: fmtTokens },
  activeMs: { label: "Agent hours", color: "var(--accent-pine)", format: fmtHours },
  prompts: { label: "Prompts", color: "var(--chart-prompts)", format: fmtInt },
};

function fmtInt(n) {
  return Math.round(Number(n) || 0).toLocaleString("en-US");
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function fmtCost(n) {
  const v = Number(n) || 0;
  if (v >= 10) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

function fmtHours(ms) {
  const v = Number(ms) || 0;
  const mins = Math.round(v / 60_000);
  if (mins < 60) return `${mins}m`;
  return `${(v / 3_600_000).toFixed(2)}h`;
}

function fmtPct(ratio) {
  return `${((Number(ratio) || 0) * 100).toFixed(1)}%`;
}

function fmtDateShort(isoDate) {
  if (!isoDate) return "";
  return isoDate.slice(5);
}

function fmtRelativeTime(ms) {
  if (!ms) return "No events synced yet";
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 60) return `Last event ${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `Last event ${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `Last event ${diffHr}h ago`;
  return `Last event ${new Date(ms).toLocaleDateString()}`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function apiGet(path) {
  const headers = {};
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const res = await fetch(path, { headers });
  if (res.status === 401) {
    const err = new Error("Unauthorized");
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

function localToday() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function queryString() {
  const params = new URLSearchParams();
  params.set("range", state.range);
  if (state.range !== "all") {
    params.set("endDate", localToday());
  }
  if (state.agent && state.agent !== "all") {
    params.set("agent", state.agent);
  }
  if (state.project && state.project !== "all") {
    params.set("project", state.project);
  }
  return params.toString();
}

function renderSummary() {
  const s = state.summary;
  if (!s) return;
  const t = s.totals;

  document.getElementById("sync-status").textContent = fmtRelativeTime(t.lastEventMs);
  document.getElementById("kpi-prompts").textContent = fmtInt(t.prompts);
  document.getElementById("kpi-sessions").textContent = `${fmtInt(t.sessions)} active sessions`;
  document.getElementById("kpi-cost").textContent = fmtCost(t.costTotal);
  document.getElementById("kpi-llm-calls").textContent = `${fmtInt(t.llmCalls)} LLM calls`;
  document.getElementById("kpi-tokens").textContent = fmtTokens(t.totalTokens);
  document.getElementById("kpi-cache").textContent = `${fmtPct(t.cacheHitRate)} cache hit`;
  document.getElementById("kpi-hours").textContent = fmtHours(t.activeMs);
  document.getElementById("kpi-ui-wait").textContent = `${fmtHours(t.uiWaitMs)} UI wait excluded`;
  document.getElementById("kpi-tools").textContent = fmtInt(t.toolLeafCalls);
  document.getElementById("kpi-tool-errors").textContent = `${fmtPct(t.toolErrorRate)} error rate (${fmtInt(t.toolCalls)} raw)`;

  const agentSelect = document.getElementById("agent-filter");
  const currentAgent = state.agent;
  const availableAgents = s.availableAgents || [];
  const agentOptions = ['<option value="all">All agents</option>'].concat(
    availableAgents.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(fmtAgentName(name))}</option>`),
  );
  agentSelect.innerHTML = agentOptions.join("");
  agentSelect.value = availableAgents.includes(currentAgent) ? currentAgent : "all";

  const select = document.getElementById("project-filter");
  const current = state.project;
  const available = s.availableProjects || [];
  const options = ['<option value="all">All projects</option>'].concat(
    available.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`),
  );
  select.innerHTML = options.join("");
  select.value = available.includes(current) ? current : "all";
}

function renderChart() {
  const container = document.getElementById("chart-container");
  const readout = document.getElementById("chart-hover-readout");
  const series = state.summary?.timeseries ?? [];

  if (series.length === 0) {
    container.innerHTML =
      '<div class="empty-state">No activity recorded for this range. Run an agent session with telemetry enabled and sync to D1.</div>';
    readout.textContent = "No daily data available.";
    return;
  }

  const meta = METRIC_META[state.metric] || METRIC_META.costTotal;
  const measuredW = container.clientWidth || 960;
  const width = Math.max(320, Math.round(measuredW));
  const height = width < 520 ? 190 : 220;
  const pad = { top: 14, right: 14, bottom: 28, left: width < 520 ? 48 : 60 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const values = series.map((d) => Number(d[state.metric]) || 0);
  const maxVal = Math.max(...values, 0);
  const safeMax = maxVal > 0 ? maxVal * 1.12 : 1;

  const slotW = plotW / series.length;
  const barW = Math.max(3, Math.min(34, slotW * 0.72));
  const barOffset = (slotW - barW) / 2;

  const gridSteps = [0, 0.5, 1];
  const gridSvg = gridSteps
    .map((ratio) => {
      const y = pad.top + plotH - ratio * plotH;
      const valLabel = meta.format(safeMax * ratio);
      return `
        <line class="chart-grid-line" x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}" />
        <text class="chart-axis-label" x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end">${escapeHtml(valLabel)}</text>
      `;
    })
    .join("");

  const maxLabels = width < 520 ? 4 : 8;
  const labelStep = Math.max(1, Math.ceil(series.length / maxLabels));
  const minGapFromLast = Math.max(2, Math.ceil(labelStep * 0.85));
  const barsSvg = series
    .map((day, idx) => {
      const val = Number(day[state.metric]) || 0;
      const barH = maxVal > 0 ? Math.max(val > 0 ? 2 : 0, (val / safeMax) * plotH) : 0;
      const x = pad.left + idx * slotW + barOffset;
      const y = pad.top + plotH - barH;
      const isLast = idx === series.length - 1;
      const showLabel =
        isLast || (idx % labelStep === 0 && series.length - 1 - idx >= minGapFromLast);
      const labelX = pad.left + idx * slotW + slotW / 2;
      const anchor = isLast && series.length > 1 ? "end" : idx === 0 && series.length > 1 ? "start" : "middle";
      const adjustedLabelX = anchor === "end" ? pad.left + plotW : anchor === "start" ? pad.left : labelX;

      return `
        <g class="bar-hit" tabindex="0" data-idx="${idx}" aria-label="${escapeHtml(day.localDate)}: ${escapeHtml(meta.format(val))}">
          <rect x="${(pad.left + idx * slotW).toFixed(1)}" y="${pad.top}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent" />
          <rect class="bar-rect" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="2" style="fill: ${meta.color}" />
          ${
            showLabel
              ? `<text class="chart-axis-label" x="${adjustedLabelX.toFixed(1)}" y="${height - 8}" text-anchor="${anchor}">${escapeHtml(fmtDateShort(day.localDate))}</text>`
              : ""
          }
        </g>
      `;
    })
    .join("");

  container.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Daily ${escapeHtml(meta.label)} chart">
      ${gridSvg}
      ${barsSvg}
    </svg>
  `;

  const updateReadout = (idx) => {
    const d = series[idx];
    if (!d) return;
    readout.textContent = `${d.localDate} · Cost ${fmtCost(d.costTotal)} · Tokens ${fmtTokens(d.totalTokens)} · Hours ${fmtHours(d.activeMs)} · Prompts ${fmtInt(d.prompts)}`;
  };

  updateReadout(series.length - 1);

  container.querySelectorAll(".bar-hit").forEach((el) => {
    const idx = Number(el.getAttribute("data-idx"));
    el.addEventListener("mouseenter", () => updateReadout(idx));
    el.addEventListener("focus", () => updateReadout(idx));
  });
}

function renderModels() {
  const tbody = document.getElementById("models-tbody");
  if (!state.models.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No model calls recorded in this range.</td></tr>';
    return;
  }

  tbody.innerHTML = state.models
    .map((m) => {
      const levels = (m.thinkingBreakdown || [])
        .map((b) => `${b.thinkingLevel}: ${fmtInt(b.calls)}`)
        .join(" · ");
      return `
        <tr>
          <td class="primary-cell">
            ${escapeHtml(m.modelId)}
            <span class="sub-line">${escapeHtml(m.provider)} · ${escapeHtml(levels)}</span>
          </td>
          <td class="num">${fmtInt(m.calls)}</td>
          <td class="num">${fmtTokens(m.totalTokens)}</td>
          <td class="num">${fmtTokens(m.reasoningTokens)}</td>
          <td class="num">${fmtCost(m.costTotal)}</td>
        </tr>
      `;
    })
    .join("");
}

function renderAgents() {
  const panel = document.getElementById("agents-panel");
  const tbody = document.getElementById("agents-tbody");
  if (!state.agents.length) {
    panel.hidden = true;
    tbody.innerHTML = "";
    return;
  }

  panel.hidden = false;
  tbody.innerHTML = state.agents
    .map(
      (a) => `
      <tr>
        <td class="primary-cell">
          <span class="${agentBadgeClass(a.agent)}">${escapeHtml(fmtAgentName(a.agent))}</span>
        </td>
        <td class="num">${fmtInt(a.sessions)}</td>
        <td class="num">${fmtInt(a.prompts)}</td>
        <td class="num">${fmtTokens(a.totalTokens)}</td>
        <td class="num">${fmtInt(a.toolCalls)}</td>
        <td class="num">${fmtHours(a.activeMs)}</td>
        <td class="num">${fmtCost(a.costTotal)}</td>
      </tr>
    `,
    )
    .join("");
}

function renderProjects() {
  const tbody = document.getElementById("projects-tbody");
  if (!state.projects.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No projects recorded in this range.</td></tr>';
    return;
  }

  tbody.innerHTML = state.projects
    .map(
      (p) => `
      <tr>
        <td class="primary-cell">
          ${escapeHtml(p.name)}
          <span class="sub-line">${fmtInt(p.machineCount)} machine${p.machineCount === 1 ? "" : "s"}</span>
        </td>
        <td class="num">${fmtInt(p.sessions)}</td>
        <td class="num">${fmtInt(p.prompts)}</td>
        <td class="num">${fmtHours(p.activeMs)}</td>
        <td class="num">${fmtCost(p.costTotal)}</td>
      </tr>
    `,
    )
    .join("");
}

function renderToolsAndSessions() {
  const toolsView = document.getElementById("tools-view");
  const sessionsView = document.getElementById("sessions-view");
  const note = document.getElementById("detail-summary-note");

  toolsView.hidden = state.tab !== "tools";
  sessionsView.hidden = state.tab !== "sessions";

  if (state.tab === "tools") {
    const t = state.tools.totals;
    note.textContent = `Leaf ${fmtInt(t.leafCalls)} · Nested ${fmtInt(t.nestedCalls)} · Total ${fmtInt(t.totalCalls)} · Blocked ${fmtInt(t.blocked)}`;
    const tbody = document.getElementById("tools-tbody");
    if (!state.tools.rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No tool executions recorded in this range.</td></tr>';
      return;
    }
    tbody.innerHTML = state.tools.rows
      .map((r) => {
        const errRate = fmtPct(r.totalCalls > 0 ? r.errors / r.totalCalls : 0);
        const avg = r.avgDurationMs !== null ? `${Math.round(r.avgDurationMs)}ms` : "—";
        return `
          <tr>
            <td class="primary-cell">${escapeHtml(r.toolName)}</td>
            <td class="num">${fmtInt(r.leafCalls)}</td>
            <td class="num">${fmtInt(r.nestedCalls)}</td>
            <td class="num">${r.errors > 0 ? `<span class="badge badge-warn">${fmtInt(r.errors)} (${errRate})</span>` : "0"}</td>
            <td class="num">${fmtInt(r.blocked)}</td>
            <td class="num">${avg}</td>
          </tr>
        `;
      })
      .join("");
    return;
  }

  note.textContent = `Showing ${state.sessions.length} most recent sessions`;
  const tbody = document.getElementById("sessions-tbody");
  if (!state.sessions.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No sessions recorded in this range.</td></tr>';
    return;
  }
  tbody.innerHTML = state.sessions
    .map((s) => {
      const subLabel = [s.gitBranch, s.sessionName].filter(Boolean).join(" · ") || s.id.slice(0, 12);
      const started = new Date(s.startedAtMs).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      return `
        <tr>
          <td class="primary-cell">
            ${escapeHtml(s.projectName)}
            <span class="sub-line">${escapeHtml(subLabel)}</span>
          </td>
          <td>
            <div class="badge-group">
              <span class="${agentBadgeClass(s.agent)}">${escapeHtml(fmtAgentName(s.agent))}</span>
              <span class="badge">${escapeHtml(s.mode)}</span>
              ${s.isSubagent ? '<span class="badge">subagent</span>' : ""}
            </div>
          </td>
          <td class="num">${fmtInt(s.prompts)}</td>
          <td class="num">${fmtTokens(s.totalTokens)}</td>
          <td class="num">${fmtHours(s.activeMs)}</td>
          <td class="num">${fmtCost(s.costTotal)}</td>
          <td class="num">${escapeHtml(started)}</td>
        </tr>
      `;
    })
    .join("");
}

async function loadSessions(qs) {
  const errorBanner = document.getElementById("error-banner");
  const authBanner = document.getElementById("auth-banner");
  const note = document.getElementById("detail-summary-note");
  note.textContent = "Loading recent sessions...";
  try {
    const sessionsRes = await apiGet(`/api/stats/sessions?${qs}&limit=30`);
    if (qs !== queryString()) return;
    authBanner.hidden = true;
    state.sessions = sessionsRes.sessions || [];
    state.sessionsLoadedKey = qs;
    renderToolsAndSessions();
  } catch (err) {
    if (err && err.status === 401) {
      authBanner.hidden = false;
      document.getElementById("sync-status").textContent = "Authentication required";
      return;
    }
    errorBanner.textContent = `Could not load recent sessions (${err instanceof Error ? err.message : String(err)}).`;
    errorBanner.hidden = false;
  }
}

async function loadAll() {
  const errorBanner = document.getElementById("error-banner");
  const authBanner = document.getElementById("auth-banner");
  errorBanner.hidden = true;

  const qs = queryString();
  try {
    const data = await apiGet(`/api/stats/dashboard?${qs}`);
    if (qs !== queryString()) return;

    authBanner.hidden = true;
    state.summary = data.summary || null;
    state.agents = data.agents || [];
    state.projects = data.projects || [];
    state.models = data.models || [];
    state.tools = data.tools || { rows: [], totals: { totalCalls: 0, leafCalls: 0, nestedCalls: 0, errors: 0, blocked: 0 } };
    state.sessions = [];
    state.sessionsLoadedKey = null;

    renderSummary();
    renderChart();
    renderAgents();
    renderModels();
    renderProjects();
    renderToolsAndSessions();

    if (state.tab === "sessions") {
      await loadSessions(qs);
    }
  } catch (err) {
    if (err && err.status === 401) {
      authBanner.hidden = false;
      document.getElementById("sync-status").textContent = "Authentication required";
      return;
    }
    errorBanner.textContent = `Could not load telemetry data (${err instanceof Error ? err.message : String(err)}).`;
    errorBanner.hidden = false;
  }
}

document.querySelectorAll("[data-range]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.range = btn.getAttribute("data-range") || "30d";
    document.querySelectorAll("[data-range]").forEach((b) => b.classList.toggle("active", b === btn));
    void loadAll();
  });
});

document.querySelectorAll("[data-metric]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.metric = btn.getAttribute("data-metric") || "costTotal";
    document.querySelectorAll("[data-metric]").forEach((b) => b.classList.toggle("active", b === btn));
    renderChart();
  });
});

document.querySelectorAll("[data-tab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.tab = btn.getAttribute("data-tab") || "tools";
    document.querySelectorAll("[data-tab]").forEach((b) => {
      const isActive = b === btn;
      b.classList.toggle("active", isActive);
      b.setAttribute("aria-selected", isActive ? "true" : "false");
    });
    renderToolsAndSessions();
    const qs = queryString();
    if (state.tab === "sessions" && state.sessionsLoadedKey !== qs) {
      void loadSessions(qs);
    }
  });
});

document.getElementById("agent-filter").addEventListener("change", (e) => {
  state.agent = e.target.value || "all";
  void loadAll();
});

document.getElementById("project-filter").addEventListener("change", (e) => {
  state.project = e.target.value || "all";
  void loadAll();
});

document.getElementById("refresh-btn").addEventListener("click", () => {
  void loadAll();
});

document.getElementById("auth-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const val = document.getElementById("token-input").value.trim();
  if (!val) return;
  state.token = val;
  sessionStorage.setItem("telemetry_dashboard_token", val);
  void loadAll();
});

let resizeTimer = null;
window.addEventListener("resize", () => {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.summary) renderChart();
  }, 120);
});

document.getElementById("theme-toggle").addEventListener("click", () => {
  const next = isDarkTheme() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("telemetry_dashboard_theme", next);
  } catch {}
  syncThemeUI();
});

colorSchemeQuery.addEventListener("change", () => {
  if (!document.documentElement.dataset.theme) syncThemeUI();
});

syncThemeUI();
void loadAll();
