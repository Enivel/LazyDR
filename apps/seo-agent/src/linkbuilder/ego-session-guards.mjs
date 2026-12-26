/**
 * Ego Lite 自动化会话防打断护栏：
 * 1) 在自动化页面内静默拒绝 notifications / push / geolocation 权限请求（仅作用域当前自动化页面，不修改全局用户配置）；
 * 2) 保护 TaskSpace 标签页同步，防止瞬态异常或权限弹窗误清页表并伪造「浏览器标签页已全部关闭」。
 */

export const SUPPRESS_PERMISSION_PROMPTS_JS = `(() => {
  try {
    if (globalThis.__lbPermGuardInstalled) return;
    globalThis.__lbPermGuardInstalled = true;

    const deniedPromise = () => Promise.resolve("denied");

    if (typeof Notification !== "undefined") {
      try {
        Object.defineProperty(Notification, "permission", {
          get: () => "denied",
          configurable: true,
        });
      } catch {}
      try {
        Object.defineProperty(Notification, "requestPermission", {
          value: (cb) => {
            if (typeof cb === "function") {
              try { cb("denied"); } catch {}
            }
            return deniedPromise();
          },
          configurable: true,
          writable: true,
        });
      } catch {
        try {
          Notification.requestPermission = (cb) => {
            if (typeof cb === "function") {
              try { cb("denied"); } catch {}
            }
            return deniedPromise();
          };
        } catch {}
      }
    }

    if (typeof PushManager !== "undefined" && PushManager.prototype) {
      try {
        PushManager.prototype.subscribe = () =>
          Promise.reject(new DOMException("Registration failed - permission denied", "NotAllowedError"));
      } catch {}
      try {
        PushManager.prototype.permissionState = () => deniedPromise();
      } catch {}
    }

    if (typeof navigator !== "undefined" && navigator.geolocation) {
      const geoDenied = (errCb) => {
        if (typeof errCb === "function") {
          try {
            errCb({
              code: 1,
              PERMISSION_DENIED: 1,
              POSITION_UNAVAILABLE: 2,
              TIMEOUT: 3,
              message: "User denied Geolocation",
            });
          } catch {}
        }
      };
      try {
        navigator.geolocation.getCurrentPosition = (_ok, errCb) => {
          geoDenied(errCb);
        };
      } catch {}
      try {
        navigator.geolocation.watchPosition = (_ok, errCb) => {
          geoDenied(errCb);
          return 0;
        };
      } catch {}
    }

    if (typeof navigator !== "undefined" && navigator.clipboard) {
      const clipDenied = () =>
        Promise.reject(new DOMException("Read permission denied.", "NotAllowedError"));
      try {
        Object.defineProperty(navigator.clipboard, "readText", {
          value: clipDenied,
          configurable: true,
          writable: true,
        });
      } catch {
        try { navigator.clipboard.readText = clipDenied; } catch {}
      }
      try {
        Object.defineProperty(navigator.clipboard, "read", {
          value: clipDenied,
          configurable: true,
          writable: true,
        });
      } catch {
        try { navigator.clipboard.read = clipDenied; } catch {}
      }
    }
    if (typeof Clipboard !== "undefined" && Clipboard.prototype) {
      const clipDenied = () =>
        Promise.reject(new DOMException("Read permission denied.", "NotAllowedError"));
      try { Clipboard.prototype.readText = clipDenied; } catch {}
      try { Clipboard.prototype.read = clipDenied; } catch {}
    }

    if (typeof navigator !== "undefined" && navigator.mediaDevices) {
      try {
        navigator.mediaDevices.getUserMedia = () =>
          Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
      } catch {}
    }

    if (typeof navigator !== "undefined" && navigator.permissions && typeof navigator.permissions.query === "function") {
      const origQuery = navigator.permissions.query.bind(navigator.permissions);
      const suppressed = new Set(["notifications", "push", "geolocation", "clipboard-read", "camera", "microphone", "midi"]);
      try {
        navigator.permissions.query = (desc) => {
          const name = desc && typeof desc.name === "string" ? desc.name.toLowerCase() : "";
          if (suppressed.has(name)) {
            return Promise.resolve({
              name,
              state: "denied",
              onchange: null,
              addEventListener() {},
              removeEventListener() {},
              dispatchEvent() { return false; },
            });
          }
          return origQuery(desc);
        };
      } catch {}
    }
  } catch {}
})()`;

const PERMISSION_PROMPT_RE = /permission prompt|浏览器弹出权限弹窗/i;
const CONTROL_INTERRUPTED_RE = /space.*(closed|not found|finished)|not active|inactive|delegated|user.*control|ownership/i;

function toErrorMessage(err) {
  if (err instanceof Error) return err.message.split("\n")[0].trim();
  return String(err ?? "").split("\n")[0].trim();
}

export function isPermissionPromptError(err) {
  return PERMISSION_PROMPT_RE.test(toErrorMessage(err));
}

export function isControlInterruptedError(err) {
  return CONTROL_INTERRUPTED_RE.test(toErrorMessage(err));
}

export function formatEgoControlError(err) {
  const msg = toErrorMessage(err);
  if (!msg) return "Ego 任务空间控制权已中断";
  if (isPermissionPromptError(msg)) {
    return msg.startsWith("浏览器弹出权限弹窗") ? msg : `浏览器弹出权限弹窗，Ego 暂停了自动控制：${msg}`;
  }
  if (isControlInterruptedError(msg)) {
    return msg.startsWith("Ego 任务空间控制权已中断") ? msg : `Ego 任务空间控制权已中断：${msg}`;
  }
  return msg;
}

/**
 * 同步并校对 TaskSpace 标签页表：
 * - fetchTabs 抛错时绝不清空既有页表；若属于权限弹窗/控制权中断，设置 controlInterrupted=true 并显式抛错；
 * - 若已有标签页但偶发返回空数组 []，延迟 emptyRetryMs 再确认一次，避免瞬态空白误删全部页签。
 */
export async function reconcileSessionTabs(s, fetchTabs, options = {}) {
  const { adopt, onNewPage, emptyRetryMs = 250, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = options;

  const readTabs = async () => {
    try {
      return await fetchTabs();
    } catch (err) {
      if (isPermissionPromptError(err) || isControlInterruptedError(err)) {
        s.controlInterrupted = true;
        throw new Error(formatEgoControlError(err));
      }
      if (s.pages.size > 0) return null;
      throw err;
    }
  };

  let tabs = await readTabs();
  if (tabs === null) return null;

  if (Array.isArray(tabs) && tabs.length === 0 && s.pages.size > 0) {
    if (emptyRetryMs > 0) await sleep(emptyRetryMs);
    tabs = await readTabs();
    if (tabs === null) return null;
  }

  if (!Array.isArray(tabs)) return tabs;
  s.controlInterrupted = false;

  const aliveLabels = new Set();
  const newlyRegistered = [];
  let newlyAdopted = null;

  for (const tab of tabs) {
    let label = tab?.label;
    if (!label && tab?.page && typeof adopt === "function") {
      try {
        const adopted = await adopt(tab.page);
        label = adopted?.label;
        if (label) newlyAdopted = label;
      } catch {
        continue;
      }
    }
    if (!label) continue;
    aliveLabels.add(label);
    if (!s.labelToNum.has(label)) {
      const num = s.nextNum++;
      s.pages.set(num, label);
      s.labelToNum.set(label, num);
      newlyRegistered.push(label);
    }
  }

  for (const label of newlyRegistered) {
    if (typeof onNewPage === "function") {
      await onNewPage(label);
    }
  }

  for (const [num, label] of [...s.pages.entries()]) {
    if (!aliveLabels.has(label)) {
      s.pages.delete(num);
      s.labelToNum.delete(label);
    }
  }

  if (newlyAdopted && s.labelToNum.has(newlyAdopted)) {
    s.activeNum = s.labelToNum.get(newlyAdopted);
  } else if (!s.pages.has(s.activeNum)) {
    s.activeNum = [...s.pages.keys()].at(-1) ?? 1;
  }

  return tabs;
}

/**
 * Playwright 与 Ego 共用同一段页面脚本。提交前绑定目标表单，提交后只读该表单
 * 本轮产生的校验错误。页面跳转、节点替换或没有可靠的表单关联时，不推断校验拦截。
 */
export function submissionContextScript({ ref, key } = {}) {
  return String.raw`(() => {
    const { ref, key } = ${JSON.stringify({ ref, key })};
    const result = { kind: "unknown", validationBlocked: false, validationErrors: [], url: location.href };
    const previous = window.__lbSubmissionProbe;
    previous?.dispose();
    delete window.__lbSubmissionProbe;
    const readErrors = (form) => {
      const messages = [];
      const fields = form.querySelectorAll("input:invalid,textarea:invalid,select:invalid,[aria-invalid=true],.invalid-feedback,.error-message,.field-error,.form-error,.input-error,.help-block.error,.errorlist li");
      for (const el of fields) {
        if (messages.length >= 6) break;
        if (!el.getClientRects().length || getComputedStyle(el).visibility === "hidden") continue;
        if (el.matches("input,textarea,select")) {
          const name = el.labels?.[0]?.innerText || el.placeholder || el.name || el.tagName;
          const limit = el.minLength > 0 ? "，最少 " + el.minLength : el.maxLength > 0 && el.maxLength < 100000 ? "，最多 " + el.maxLength : "";
          messages.push(("字段「" + name.slice(0, 40) + "」校验未通过 [当前 " + el.value.length + " 字" + limit + "] " + (el.validationMessage || "")).slice(0, 180));
        } else if (el.innerText?.trim()) {
          messages.push(el.innerText.trim().slice(0, 180));
        }
      }
      return messages;
    };
    if (!ref && !key) {
      if (!previous || !previous.form.isConnected || previous.url !== location.href) return result;
      result.validationErrors = readErrors(previous.form);
      result.validationBlocked = previous.invalid || result.validationErrors.some(msg => !previous.errors.includes(msg));
      return result;
    }
    const findRef = (root) => {
      const hit = root.querySelector('[data-lb-ref="' + CSS.escape(ref) + '"]');
      if (hit) return hit;
      for (const el of root.querySelectorAll("*")) {
        if (!el.shadowRoot) continue;
        const child = findRef(el.shadowRoot);
        if (child) return child;
      }
    };
    let el = ref ? findRef(document) : document.activeElement;
    while (!ref && el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (!el || el.matches("body,html,iframe")) return result;
    const form = el.form || el.closest("form");
    const isSearch = el.closest('[role=search],[role=searchbox]') || el.type === "search" ||
      (form && (form.getAttribute("role") === "search" ||
        (form.querySelector('input[type=search],input[role=searchbox],input[name=q],input[name=search]') &&
          !form.querySelector('textarea,input[type=url],[contenteditable=true]'))));
    const isAuth = form && form.querySelector("input[type=password]") &&
      !form.querySelector("textarea,input[type=url],[contenteditable=true]") &&
      !Array.from(form.querySelectorAll("input:not([type=password]):not([type=hidden])")).some(input => /^https?:\/\//i.test(input.value)) &&
      !/profile|publish|post|comment|资料|发布|评论/i.test(el.innerText || "");
    const isChoice = el.matches('select,[role=option],[role=listbox],[role=menuitem],[role=combobox][aria-expanded=true],[aria-autocomplete][aria-expanded=true]');
    const newline = key && !/(?:control|meta|alt)\+/i.test(key) && (el.matches('textarea,[aria-multiline=true]') || el.isContentEditable);
    if (isSearch || isAuth || isChoice || newline || (key && el.matches('input[type=search],input[name=q],input[name=search]'))) {
      result.kind = "normal";
      return result;
    }
    if (form) {
      const probe = { form, url: location.href, errors: readErrors(form), invalid: false, dispatched: false };
      const onClick = () => { probe.dispatched = true; };
      el.addEventListener("click", onClick, true);
      const onInvalid = (ev) => { if (ev.target.form === form) probe.invalid = true; };
      form.addEventListener("invalid", onInvalid, true);
      probe.dispose = () => {
        form.removeEventListener("invalid", onInvalid, true);
        el.removeEventListener("click", onClick, true);
      };
      window.__lbSubmissionProbe = probe;
      if (el.type === "submit" || el.type === "image" || (key && el.tagName === "INPUT")) result.kind = "submit";
    }
    return result;
  })()`;
}


// 只在页面内判断可见结构。账号、页面内容、地址参数和登录凭据都不返回给控制进程。
const ACCOUNT_PAGE_STATE = String.raw`(() => {
  if (location.protocol !== "https:" || location.port || document.readyState === "loading") return "unknown";
  const visible = (selector, matches = () => true) => Array.from(document.querySelectorAll(selector)).some(el => {
    if (!matches(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1 || getComputedStyle(el).visibility !== "visible") return false;
    for (let parent = el; parent; parent = parent.parentElement) {
      if (parent.hidden || parent.getAttribute("aria-hidden") === "true" || Number(getComputedStyle(parent).opacity) === 0) return false;
    }
    return true;
  });
  if (location.hostname === "accounts.google.com") {
    // 选账号、密码、二步验证、授权和异常页面都不能代表退出。
    if (!/^\/(?:v\d+\/)?signin\/(?:v\d+\/)?identifier\/?$/i.test(location.pathname)) return "unknown";
    if (visible('input[type=password],input[autocomplete="one-time-code"],[data-identifier],[data-email]')) return "unknown";
    return visible('input#identifierId,input[name=identifier],input[name=Email],input[type=email]') ? "signed_out" : "unknown";
  }
  if (location.hostname !== "myaccount.google.com" || !document.body || /^\/intro(?:\/|$)/.test(location.pathname) ||
      visible('input[type=password],input[type=email]')) return "unknown";
  const accountLink = pattern => visible("a[href]", a => a.origin === "https://accounts.google.com" && pattern.test(a.pathname));
  if (accountLink(/\/(?:ServiceLogin|signin)(?:\/|$)/i)) return "unknown";
  const profile = accountLink(/^\/(?:SignOutOptions|Logout)\/?$/);
  const section = pattern => visible("a[href]", a => a.origin === location.origin && pattern.test(a.pathname));
  const personal = section(/^\/(?:u\/\d+\/)?personal-info\/?$/);
  const security = section(/^\/(?:u\/\d+\/)?(?:security|data-and-privacy)\/?$/);
  return profile || (personal && security) ? "ok" : "unknown";
})()`;

/** Ego 与本地浏览器共用同一个临时页面探测。禁止把传输失败解释成已登录或已退出。 */
export async function probeGoogleSession(page) {
  try {
    const response = await page.goto("https://myaccount.google.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
    const status = typeof response?.status === "function" ? response.status() : response?.status;
    if (typeof status === "number" && (status < 200 || status >= 300)) return "unknown";
    await page.waitForTimeout(1500);
    const state = await page.evaluate(ACCOUNT_PAGE_STATE);
    if (state !== "ok" && state !== "signed_out") return "unknown";
    // 二次确认，避免中间页还在跳转时恢复队列。
    await page.waitForTimeout(250);
    return await page.evaluate(ACCOUNT_PAGE_STATE) === state ? state : "unknown";
  } catch {
    return "unknown";
  }
}
