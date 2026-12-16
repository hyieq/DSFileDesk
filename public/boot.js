/* 启动过渡页脚本（独立文件：应用 CSP 是 script-src 'self'，内联脚本会被拦） */
(function () {
  var root = document.documentElement;
  try {
    var saved = localStorage.getItem("filedesk-theme");
    if (saved === "light" || saved === "dark") {
      root.dataset.theme = saved;
    } else if (matchMedia("(prefers-color-scheme: dark)").matches) {
      root.dataset.theme = "dark";
    } else {
      root.dataset.theme = "light";
    }
    /* 手机端固定米白主题，和 mobileTheme.css 一致 */
    if (matchMedia("(max-width: 760px)").matches) {
      root.dataset.theme = "light";
    }
  } catch (e) {}
})();

(function () {
  var host = location.host || "";
  var hostEl = document.getElementById("boot-host");
  var textEl = document.getElementById("boot-text");
  if (hostEl) {
    if (host) {
      hostEl.textContent = host;
    } else {
      hostEl.style.display = "none";
      if (textEl) textEl.textContent = "正在启动";
    }
  }
  window.__fdBootStatus = function (text) {
    var el = document.getElementById("boot-text");
    if (el) el.textContent = text;
  };
  window.__fdBootDone = function () {
    var el = document.getElementById("boot");
    if (!el || el.classList.contains("boot-out")) return;
    el.classList.add("boot-out");
    setTimeout(function () {
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }, 300);
  };
})();
