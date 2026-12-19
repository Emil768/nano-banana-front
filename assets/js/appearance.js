/* Глобальная конфигурация оформления. locked применяет active ко всем пользователям. */
(() => {
  const config = {
    active: "new-year",
    locked: true,
    styles: {
      default: { label: "Обычное" },
      "new-year": { label: "Новогоднее", css: "/assets/css/styles/new-year.css?v=3" },
    },
  };
  const root = document.documentElement;
  root.toggleAttribute("data-style-locked", config.locked);
  const key = "nano_style";
  const themeKey = "nano_theme";
  function setTheme(theme) {
    if (theme === "light") root.dataset.theme = "light";
    else delete root.dataset.theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#ffffff" : "#131210");
  }
  try { setTheme(localStorage.getItem(themeKey) === "dark" ? "dark" : "light"); } catch { setTheme("light"); }
  const valid = value => Object.hasOwn(config.styles, value);
  const globalStyle = valid(config.active) ? config.active : "default";
  let saved;
  try { saved = localStorage.getItem(key); } catch {}
  root.dataset.style = config.locked || saved === null || saved === undefined
    ? globalStyle : valid(saved) ? saved : "default";

  for (const [id, style] of Object.entries(config.styles)) {
    if (!style.css) continue;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = style.css;
    link.addEventListener("error", () => {
      delete config.styles[id];
      if (root.dataset.style === id) root.dataset.style = "default";
      for (const control of document.querySelectorAll("[data-style-select]")) {
        control.querySelector(`option[value="${id}"]`)?.remove();
        control.value = root.dataset.style;
        control.parentElement.title = config.styles[root.dataset.style].label;
      }
    });
    document.head.append(link);
  }

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-theme-toggle]").forEach(button => {
      button.addEventListener("click", () => {
        const theme = root.dataset.theme === "light" ? "dark" : "light";
        setTheme(theme);
        try { localStorage.setItem(themeKey, theme); } catch {}
      });
    });
    const controls = [...document.querySelectorAll("[data-style-select]")];
    for (const control of controls) {
      for (const [value, style] of Object.entries(config.styles)) {
        control.add(new Option(style.label, value));
      }
      control.value = root.dataset.style;
      control.parentElement.title = config.styles[root.dataset.style].label;
      control.disabled = config.locked;
      control.addEventListener("change", () => {
        if (config.locked) return;
        const style = valid(control.value) ? control.value : "default";
        root.dataset.style = style;
        for (const item of controls) {
          item.value = style;
          item.parentElement.title = config.styles[style].label;
        }
        try { localStorage.setItem(key, style); } catch {}
      });
    }
  });
})();
