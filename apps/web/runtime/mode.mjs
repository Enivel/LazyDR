// Only the dedicated loopback Node launcher sets this server-side marker.
// It is not derived from process.env, a header, a cookie or the request URL.
export const localWorkbench = Symbol.for("lazydr.local-workbench");
