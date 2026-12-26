/**
 * Ego Lite 窗口（TaskSpace）统一标识、分类与安全回收模块。
 *
 * 被 Node 侧（ego-browser.ts / routes.ts）与 Ego 桥接进程（ego-bridge-script.mjs）共用，
 * 保证两端对工作台窗口标识、活跃/僵尸判定及安全关闭策略完全一致。
 */

export const SEO_SPACE_PREFIX = "SEO · ";

const KIND_TO_LABEL = {
  task: "任务",
  pool: "并发池",
  profile: "抓取",
  verify: "核验",
  login: "登录",
  probe: "探活",
};

const LABEL_TO_KIND = {
  任务: "task",
  并发池: "pool",
  抓取: "profile",
  核验: "verify",
  登录: "login",
  探活: "probe",
};

const LEGACY_EXACT_MAP = {
  "SEO Google 登录": { kind: "login", label: "Google" },
  "seo-cookie-check": { kind: "probe", label: "Cookie" },
  "seo-google-check": { kind: "probe", label: "Google" },
};

function cleanLabel(raw, fallback = "site") {
  const normalized = String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (normalized || fallback).slice(0, 36);
}

/**
 * 为外链工作台创建的 Ego TaskSpace 生成统一标识名称。
 * 示例：`SEO · 任务 · example.com · #3`、`SEO · 核验 · example.com · #5`、`SEO · 登录 · Google`
 */
export function formatManagedSpaceName(kind, label, seq) {
  const kindLabel = KIND_TO_LABEL[kind] ?? KIND_TO_LABEL.task;
  const safeLabel = cleanLabel(label, kind === "login" ? "Google" : "site");
  if (kind === "login" && (seq == null || seq === "")) {
    return `${SEO_SPACE_PREFIX}${kindLabel} · ${safeLabel}`;
  }
  const suffix = seq != null && seq !== "" ? ` · #${seq}` : "";
  return `${SEO_SPACE_PREFIX}${kindLabel} · ${safeLabel}${suffix}`;
}

/**
 * 识别一个 TaskSpace 名称是否属于外链工作台，并解析其用途分类。
 * 严格匹配本工作台新旧白名单标识，绝不匹配用户自建窗口或其他 Agent 的窗口。
 */
export function classifySpaceName(rawName) {
  const name = String(rawName ?? "").trim();
  if (!name) return { managed: false, kind: "external", label: "" };

  const legacyExact = LEGACY_EXACT_MAP[name];
  if (legacyExact) {
    return { managed: true, kind: legacyExact.kind, label: legacyExact.label, legacy: true };
  }

  if (name.startsWith("SEO 核验 · ")) {
    return {
      managed: true,
      kind: "verify",
      label: name.slice("SEO 核验 · ".length).trim(),
      legacy: true,
    };
  }

  if (name.startsWith(SEO_SPACE_PREFIX)) {
    const rest = name.slice(SEO_SPACE_PREFIX.length);
    const parts = rest.split(" · ").map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2 && LABEL_TO_KIND[parts[0]]) {
      const kind = LABEL_TO_KIND[parts[0]];
      const bodyParts = parts.slice(1);
      if (bodyParts.length > 1 && /^#?\d+$/.test(bodyParts[bodyParts.length - 1])) {
        bodyParts.pop();
      }
      return { managed: true, kind, label: bodyParts.join(" · "), legacy: false };
    }
    // 兼容历史格式：`SEO · cbseguess.com · 7`
    const bodyParts = [...parts];
    if (bodyParts.length > 1 && /^#?\d+$/.test(bodyParts[bodyParts.length - 1])) {
      bodyParts.pop();
    }
    return { managed: true, kind: "legacy", label: bodyParts.join(" · ") || rest, legacy: true };
  }

  return { managed: false, kind: "external", label: name };
}

/**
 * 将 Ego Lite 当前返回的全量 TaskSpace 与本进程活跃托管表做交叉对账，
 * 输出每个窗口的真实归属、活跃/等待人工/僵尸/置顶/外部状态，以及聚合统计。
 */
export function inspectTaskSpaces(rawSpaces, activeRecords, now = Date.now()) {
  const activeMap =
    activeRecords instanceof Map
      ? activeRecords
      : new Map(
          Array.isArray(activeRecords)
            ? activeRecords.map((item) => [Number(item.spaceId), item])
            : [],
        );

  const items = [];
  const summary = {
    total: 0,
    managedTotal: 0,
    active: 0,
    waitingHuman: 0,
    zombie: 0,
    pinned: 0,
    external: 0,
  };

  for (const raw of Array.isArray(rawSpaces) ? rawSpaces : []) {
    const spaceId = Number(raw?.id);
    if (!Number.isFinite(spaceId)) continue;
    const name = String(raw?.name ?? "");
    const createdBy = String(raw?.createdBy ?? "unknown");
    const ownership = String(raw?.ownership ?? "unknown");
    const pinned = Boolean(raw?.pinned);
    const profileId = String(raw?.profileId ?? "");
    const profileName = String(raw?.profileName ?? "");
    const recentTabTitles = Array.isArray(raw?.recentTabTitles)
      ? raw.recentTabTitles.map((t) => String(t ?? "")).filter(Boolean).slice(0, 6)
      : [];

    const active = activeMap.get(spaceId) ?? null;
    const classified = classifySpaceName(name);
    // 已脱离会话、控制权不在程序手里的窗口只读。名称仍带 SEO 前缀也不能自动收回。
    const isManaged = createdBy === "agent" && (Boolean(active) || (ownership === "agent" && classified.managed));

    let status = "external";
    let canAutoClean = false;
    let canClose = false;
    let kind = active?.kind ?? classified.kind;
    let label = active?.label ?? classified.label;

    if (!isManaged) {
      status = "external";
      kind = "external";
      summary.external += 1;
    } else {
      summary.managedTotal += 1;
      if (active) {
        if (active.handedOff || (ownership === "agentDelegatedToUser" && active.kind !== "login")) {
          status = "waiting_human";
          summary.waitingHuman += 1;
        } else {
          status = "active";
          summary.active += 1;
        }
        canAutoClean = false;
        canClose = true;
      } else if (pinned) {
        status = "pinned";
        canAutoClean = false;
        canClose = true;
        summary.pinned += 1;
      } else {
        status = "zombie";
        canAutoClean = true;
        canClose = true;
        summary.zombie += 1;
      }
    }

    summary.total += 1;
    const createdAt = typeof active?.createdAt === "number" ? active.createdAt : null;
    items.push({
      spaceId,
      name: name || (createdBy === "user" ? `用户窗口 #${spaceId}` : `窗口 #${spaceId}`),
      kind,
      label,
      legacy: Boolean(!active && classified.legacy),
      managed: isManaged,
      status,
      canAutoClean,
      canClose,
      ownership,
      createdBy,
      pinned,
      profileId,
      profileName,
      recentTabTitles,
      sessionId: isManaged ? active?.sessionId ?? null : null,
      ...(isManaged && kind === "pool" ? { sessionIds: active?.sessionIds ?? [] } : {}),
      purpose: active?.purpose ?? null,
      createdAt,
      ageMs: createdAt != null ? Math.max(0, now - createdAt) : null,
    });
  }

  const order = { zombie: 0, waiting_human: 1, active: 2, pinned: 3, external: 4 };
  items.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || b.spaceId - a.spaceId);

  return { summary, spaces: items };
}

async function acquireTaskForClose(spaceId, entry, api, existingTask) {
  const ownership = String(entry?.ownership ?? "");
  if (ownership === "agentDelegatedToUser") {
    return await api.takeOverTaskSpace(spaceId);
  }
  if (ownership === "user") {
    return await api.claimTaskSpace(spaceId);
  }
  if (ownership === "agent") {
    if (existingTask) return existingTask;
    return await api.taskSpace(spaceId);
  }
  // 其他状态（如 inactive）：依次尝试 claim / takeOver / taskSpace
  try {
    return await api.claimTaskSpace(spaceId);
  } catch {
    try {
      return await api.takeOverTaskSpace(spaceId);
    } catch {
      return await api.taskSpace(spaceId);
    }
  }
}

/**
 * 安全并彻底地关闭一个 Ego TaskSpace：
 * 1) 先核对 listTaskSpaces()，已不存在则直接成功；
 * 2) 回收时每次核对归属、置顶和活跃状态，不能接管用户窗口。显式会话操作仍支持 takeOver/claim；
 * 3) 若第一次 finish 后仍残留（例如含多余受管页签），关闭非用户页签后重试一次 finish；
 * 4) 绝不关闭 createdBy !== "agent" 的用户自建窗口。
 */
export async function closeSpaceSafely(spaceId, api, options = {}) {
  const id = Number(spaceId);
  if (!Number.isFinite(id)) return { closed: false, reason: "无效的窗口 ID" };

  const findEntry = async () => {
    const spaces = await api.listTaskSpaces();
    if (!Array.isArray(spaces)) throw new Error("无法确认 Ego 窗口列表");
    const entry = spaces.find((s) => Number(s?.id) === id) ?? null;
    if (entry && options.cleanup && (
      entry.createdBy !== "agent" || entry.ownership !== "agent" || !classifySpaceName(entry.name).managed ||
      (entry.pinned && !options.cleanup.includePinned) || options.cleanup.isActive?.(id)
    )) {
      throw new Error("窗口已受保护或正在使用，跳过回收");
    }
    return entry;
  };

  const waitUntilGone = async (maxWaitMs = 400) => {
    const first = await findEntry();
    if (!first) return null;
    if (maxWaitMs <= 0) return first;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const next = await findEntry();
      if (!next) return null;
    }
    return await findEntry();
  };

  let entry = await findEntry();
  if (!entry) return { closed: true, alreadyGone: true };

  if (entry.createdBy !== "agent" && !options.allowExternal) {
    return { closed: false, reason: "拒绝关闭非本工作台创建的用户窗口" };
  }

  const settleWaitMs = typeof options.settleWaitMs === "number" ? options.settleWaitMs : 400;
  let lastError = null;
  let task = null;
  try {
    task = await acquireTaskForClose(id, entry, api, options.taskHandle);
    if (options.cleanup && !(await findEntry())) return { closed: true, alreadyGone: true };
    await task.finish({ keep: [] });
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    // 若传入的旧句柄已失效（如控制权曾发生切换），丢弃旧句柄重新按最新状态拿回一次
    if (options.taskHandle) {
      try {
        entry = await findEntry();
        if (!entry) return { closed: true };
        task = await acquireTaskForClose(id, entry, api, null);
        if (options.cleanup && !(await findEntry())) return { closed: true };
        await task.finish({ keep: [] });
        lastError = null;
      } catch (retryErr) {
        lastError = retryErr instanceof Error ? retryErr.message : String(retryErr);
      }
    }
  }

  entry = await waitUntilGone(settleWaitMs);
  if (!entry) return { closed: true };

  // 兜底第二轮：清理空间内非用户打开的残留标签后再 finish
  try {
    task = await acquireTaskForClose(id, entry, api, null);
    const tabs = typeof task.tabs === "function" ? await task.tabs().catch(() => []) : [];
    if (options.cleanup && !(await findEntry())) return { closed: true };
    for (const tab of Array.isArray(tabs) ? tabs : []) {
      const openedBy = String(tab?.openedBy ?? "");
      if (openedBy === "user" || (options.cleanup && openedBy !== "agent")) continue;
      if (tab?.label && typeof task.page === "function") {
        await task.page(tab.label).close().catch(() => undefined);
      }
    }
    if (options.cleanup && !(await findEntry())) return { closed: true };
    await task.finish({ keep: [] });
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
  }

  entry = await waitUntilGone(settleWaitMs);
  if (!entry) return { closed: true, retried: true };

  return {
    closed: false,
    reason: lastError
      ? `关闭失败：${lastError.split("\n")[0].slice(0, 160)}`
      : "窗口内含受保护的用户标签页，请在 Ego Lite 中手动关闭",
  };
}
