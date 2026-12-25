// Light or dark, picked before the page paints. Follows the device until someone presses the switch;
// their choice is kept on that device and every page and maker uses it.
(() => {
  const root = document.documentElement, mq = matchMedia("(prefers-color-scheme: dark)");
  const saved = () => { try { return localStorage.getItem("theme"); } catch { return null; } };
  const apply = () => {
    const t = saved() || (mq.matches ? "dark" : "light");
    root.dataset.theme = t;
    for (const b of document.querySelectorAll("[data-theme-switch]")) b.setAttribute("aria-label", t === "dark" ? "Switch to light" : "Switch to dark");
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "dark" ? "#121714" : "#f5f6f2");
  };
  apply();
  mq.addEventListener("change", apply);
  addEventListener("storage", (e) => { if (e.key === "theme") apply(); });
  document.addEventListener("DOMContentLoaded", apply);
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.("[data-theme-switch]")) return;
    try { localStorage.setItem("theme", root.dataset.theme === "dark" ? "light" : "dark"); } catch { /* private window */ }
    if (saved()) apply(); else root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  });
})();
