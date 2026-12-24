{
  let saved;
  try {
    saved = localStorage.getItem("telemetry_dashboard_theme");
  } catch {}
  const theme = saved === "light" || saved === "dark" ? saved : null;
  if (theme) document.documentElement.dataset.theme = theme;
  const isDark = theme ? theme === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = isDark ? "#0d1218" : "#f3f5f7";
}
