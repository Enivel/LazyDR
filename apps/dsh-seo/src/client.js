/* dsh 正式 browser module 格式。React 由宿主共享，无需第二份 React 或构建器。 */
window.__ModuleLoader__.load({
  id: "@seo-tools/dsh-seo",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const PANEL_ID = "seo-workbench";

    function LinkIcon({ size = 20 }) {
      return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
        h("path", { d: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" }),
        h("path", { d: "M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" }));
    }

    function Workbench() {
      const [config, setConfig] = React.useState(null);
      const [error, setError] = React.useState("");
      const [revision, setRevision] = React.useState(0);
      React.useEffect(() => {
        const controller = new AbortController();
        setError("");
        fetch("/seo/config", { signal: controller.signal, credentials: "same-origin" })
          .then((response) => { if (!response.ok) throw new Error("工作台连接失败"); return response.json(); })
          .then(setConfig)
          .catch((failure) => { if (failure.name !== "AbortError") setError(failure.message); });
        return () => controller.abort();
      }, [revision]);
      const buttonStyle = { border: "1px solid #d9dce3", borderRadius: 7, padding: "6px 10px", background: "#fff", color: "#344054", cursor: "pointer", fontSize: 12, textDecoration: "none" };
      return h("section", { style: { display: "flex", flexDirection: "column", width: "100%", height: "100%", minHeight: 0, background: "#fff", color: "#1f2937", colorScheme: "light" }, "aria-label": "外链工作台" },
        h("header", { style: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "10px 16px", borderBottom: "1px solid #e5e7eb", flexShrink: 0 } },
          h(LinkIcon, { size: 18 }),
          h("strong", { style: { fontSize: 14 } }, "外链工作台"),
          h("span", { style: { color: "#667085", fontSize: 12, marginRight: "auto" } }, "一次登录 · 多项目发布 · 经验复用"),
          config && h("a", { href: config.workbenchUrl, target: "_blank", rel: "noopener noreferrer", style: buttonStyle }, "独立窗口"),
          h("button", { type: "button", onClick: () => setRevision((value) => value + 1), style: buttonStyle }, "重新载入")),
        error && h("div", { role: "alert", style: { padding: 20, color: "#b42318" } }, `${error}。请确认 dsh 外链插件运行正常，然后重新载入。`),
        config && (!config.apiAvailable || !config.bridgeConfigured) && h("div", { role: "status", style: { padding: "10px 16px", background: "#fffaeb", color: "#92400e", fontSize: 13 } },
          !config.apiAvailable ? "SEO 服务暂时无法连接，恢复后重新载入即可继续。" : "模型桥尚未配置，完成本地服务连接后即可自动发布。"),
        !config && !error && h("div", { role: "status", style: { padding: 24, color: "#687083" } }, "正在连接外链工作台…"),
        config && h("iframe", { key: revision, src: config.workbenchUrl, title: "项目、站点与外链发布任务", style: { width: "100%", flex: "1 1 auto", minHeight: 0, border: 0 }, referrerPolicy: "no-referrer" }));
    }

    return {
      inject: ["slots", "layout"],
      apply(ctx) {
        ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: PANEL_ID }, Workbench));
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: PANEL_ID, order: 0, label: "外链工作台" }, LinkIcon));
        // 只在用户显式请求此面板的 URL 时切换，不影响普通 dsh 会话导航。
        if (window.location.hash === `#${PANEL_ID}` || new URLSearchParams(window.location.search).get("panel") === PANEL_ID) ctx.layout.selectPanel(PANEL_ID);
      },
    };
  },
});
