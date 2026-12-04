/**
 * /models —— 模型的分层分类选择与管理（TUI 全屏组件）。
 *
 * 结构是两级树：
 *   第一级 = provider（可折叠，折叠状态存盘）
 *   第二级 = 该 provider 内的模型分类（免费 / 视觉 / 推理 / 长文 / 其他，自动计算）
 * 顶部的分类 Tab（全部/T1/T2/T3/未分层/免费/视觉/推理/长文）是最外层筛选，
 * 搜索（/）匹配时自动展开所有分组。
 *
 * 按键：
 *   ↑ ↓ PageUp PageDown  在行间移动（分组头也是行）
 *   Enter                模型行=切换模型；分组头=展开/折叠
 *   Tab / Shift+Tab      切换顶部分类
 *   t                    分层循环 无→T1→T2→T3→T3→无（在模型行上）
 *   x                    清除选中模型的分层（在模型行上）
 *   o                    展开全部 provider
 *   A                    把 T1 层写进 settings.json 的 enabledModels（= pi 的常用 scope）
 *   d                    把选中模型设为默认模型（新会话生效）
 *   r                    强制刷新模型目录
 *   /                    进入搜索（直接输入，Backspace 删，Esc 退出搜索）
 *   Esc                  退出搜索；再按一次关闭
 *
 * 说明：
 *   - 分层存 ~/.pi/agent/model-manager.json：{ tiers: {...}, collapsed: [...] }
 *   - settings.json 的写入是"读-改-写"，只动 enabledModels / defaultProvider / defaultModel
 *     三个字段，格式与 pi 一致（2 空格缩进），不会覆盖其它设置。
 *   - 写入后 pi 进程内的设置副本不会立即更新：scope 与默认模型在**新会话/重启**后生效；
 *     期间若用内置 /scoped-models 保存，可能用旧值覆盖（写完尽快重启最稳）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fuzzyFilter, getSelectPageIndex, truncateToWidth } from "@earendil-works/pi-tui";
import type { Model } from "@earendil-works/pi-ai/compat";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

type Tier = 1 | 2 | 3;

/** 每屏可见行数（组件只知道宽度，不知道高度，按内置 /model 的做法取固定值）。 */
const MAX_VISIBLE = 12;

interface ManagerState {
  tiers: Record<string, Tier>;
  /** 折叠起来的 provider id。 */
  collapsed: string[];
}

function statePath(): string {
  return join(getAgentDir(), "model-manager.json");
}

function loadState(): ManagerState {
  try {
    const raw = readFileSync(statePath(), "utf-8");
    const parsed = JSON.parse(raw.replace(/^﻿/, "")) as Partial<ManagerState>;
    const tiers: Record<string, Tier> = {};
    for (const [key, value] of Object.entries(parsed.tiers ?? {})) {
      if (value === 1 || value === 2 || value === 3) tiers[key] = value;
    }
    const collapsed = Array.isArray(parsed.collapsed)
      ? parsed.collapsed.filter((entry): entry is string => typeof entry === "string")
      : [];
    return { tiers, collapsed };
  } catch {
    return { tiers: {}, collapsed: [] };
  }
}

function saveState(state: ManagerState): string | undefined {
  try {
    writeFileSync(statePath(), JSON.stringify(state, null, 2), "utf-8");
    return undefined;
  } catch (error) {
    return `保存失败: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * 只改 settings.json 里指定的字段（读-改-写，与 pi 相同的 2 空格缩进）。
 * 返回错误消息，成功返回 undefined。
 */
function patchGlobalSettings(patch: Record<string, unknown>): string | undefined {
  const path = join(getAgentDir(), "settings.json");
  try {
    const raw = existsSync(path) ? readFileSync(path, "utf-8") : "{}";
    const data = JSON.parse(raw.replace(/^﻿/, "")) as Record<string, unknown>;
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) delete data[field];
      else data[field] = value;
    }
    writeFileSync(path, JSON.stringify(data, null, 2), "utf-8");
    return undefined;
  } catch (error) {
    return `写入 settings.json 失败: ${error instanceof Error ? error.message : String(error)}`;
  }
}

type CategoryId = "all" | "t1" | "t2" | "t3" | "untiered" | "free" | "vision" | "reasoning" | "long";

interface Category {
  id: CategoryId;
  label: string;
  matches: (model: Model, tier: Tier | undefined) => boolean;
}

/** 顶部筛选 Tab（最外层）。 */
const CATEGORIES: Category[] = [
  { id: "all", label: "全部", matches: () => true },
  { id: "t1", label: "T1", matches: (_model, tier) => tier === 1 },
  { id: "t2", label: "T2", matches: (_model, tier) => tier === 2 },
  { id: "t3", label: "T3", matches: (_model, tier) => tier === 3 },
  { id: "untiered", label: "未分层", matches: (_model, tier) => tier === undefined },
  { id: "free", label: "免费", matches: (model) => model.cost.input === 0 && model.cost.output === 0 },
  { id: "vision", label: "视觉", matches: (model) => model.input.includes("image") },
  { id: "reasoning", label: "推理", matches: (model) => model.reasoning === true },
  { id: "long", label: "长文", matches: (model) => model.contextWindow >= 262_144 },
];

const TIER_CATEGORIES = new Set<CategoryId>(["t1", "t2", "t3", "untiered"]);

/** 第二级：provider 内的模型分类，按此优先级只归一类。 */
const GROUP_ORDER = ["免费", "视觉", "推理", "长文", "其他"] as const;
type GroupName = (typeof GROUP_ORDER)[number];

/** 状态栏 widget 的 key（不会碰到其它扩展的 widget）。 */
const WIDGET_KEY = "model-status";

function featureGroup(model: Model): GroupName {
  if (model.cost.input === 0 && model.cost.output === 0) return "免费";
  if (model.input.includes("image")) return "视觉";
  if (model.reasoning) return "推理";
  if (model.contextWindow >= 262_144) return "长文";
  return "其他";
}

function modelKey(model: Model): string {
  return `${model.provider}/${model.id}`;
}

function formatContext(contextWindow: number): string {
  if (contextWindow >= 1_000_000) {
    const millions = contextWindow / 1_000_000;
    return `${millions % 1 === 0 ? millions : millions.toFixed(1)}M`;
  }
  if (contextWindow >= 1_000) return `${Math.round(contextWindow / 1_000)}K`;
  return String(contextWindow);
}

function formatCost(model: Model): string {
  if (model.cost.input === 0 && model.cost.output === 0) return "免费";
  return `$${model.cost.input.toFixed(2)}`;
}

/** 状态栏第二行的价格写法：免费或 入/出 单价。 */
function costLabel(model: Model): string {
  if (model.cost.input === 0 && model.cost.output === 0) return "免费";
  const inPrice = `$${model.cost.input.toFixed(2)}/M`;
  return model.cost.output === model.cost.input ? inPrice : `${inPrice} · $${model.cost.output.toFixed(2)}/M`;
}

/** settings.json 里配置的常用 scope（enabledModels）。 */
function readEnabledModels(): string[] | undefined {
  try {
    const raw = readFileSync(join(getAgentDir(), "settings.json"), "utf-8");
    const data = JSON.parse(raw.replace(/^﻿/, "")) as { enabledModels?: string[] };
    return Array.isArray(data.enabledModels) ? data.enabledModels : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 状态栏：显示当前 provider/model、分层、是否在常用 scope、上下文、价格和思考级别。
 * 在 session_start / model_select / thinking_level_select 时刷新。
 */
function updateModelStatus(ctx: {
  hasUI: boolean;
  model?: Model;
  thinkingLevel?: string;
  ui: { setWidget(key: string, lines: string[] | undefined): void };
}): void {
  if (!ctx.hasUI) return;
  const model = ctx.model;
  if (!model) {
    ctx.ui.setWidget(WIDGET_KEY, undefined);
    return;
  }
  const tier = loadState().tiers[modelKey(model)];
  const enabled = readEnabledModels();
  const inScope = enabled ? enabled.includes(modelKey(model)) : null;
  const badges = [
    tier ? `T${tier}` : "",
    inScope === true ? "scope" : "",
  ].filter(Boolean).join(" ");
  ctx.ui.setWidget(WIDGET_KEY, [
    `${modelKey(model)} ${badges}`.trim(),
    `${formatContext(model.contextWindow)} ctx · ${costLabel(model)} · thinking ${ctx.thinkingLevel ?? "off"}`,
  ]);
}

type Row =
  | {
      kind: "provider";
      key: string;
      providerId: string;
      label: string;
      count: number;
      collapsed: boolean;
    }
  | {
      kind: "category";
      key: string;
      providerId: string;
      label: string;
      count: number;
      collapsed: boolean;
    }
  | {
      kind: "model";
      key: string;
      model: Model;
      tier: Tier | undefined;
      current: boolean;
      inScope: boolean;
    };

export default function (pi: ExtensionAPI) {
  // 状态栏：模型切换（/model、Ctrl+P、pi.setModel）和思考级别变化时刷新；
  // 会话恢复不会触发 model_select，所以 session_start 里补一次。
  pi.on("session_start", (_event, ctx) => updateModelStatus(ctx));
  pi.on("model_select", (_event, ctx) => updateModelStatus(ctx));
  pi.on("thinking_level_select", (_event, ctx) => updateModelStatus(ctx));

  pi.registerCommand("models", {
    description: "按 provider → 分类 两级分层选择和管理模型",
    handler: async (_args, ctx) => {
      updateModelStatus(ctx);
      const modelsAvailable = () => ctx.modelRegistry.getAvailable();

      // 非 TUI（RPC/JSON 等有 UI 的模式）：退回内置的单选对话框。
      if (ctx.mode !== "tui") {
        if (!ctx.hasUI) {
          ctx.ui.notify("/models 需要交互模式", "error");
          return;
        }
        const models = modelsAvailable();
        if (models.length === 0) {
          ctx.ui.notify("没有可用模型：先 /login 或设置 API key", "warning");
          return;
        }
        const labels = models.map((model) => modelKey(model));
        const chosen = await ctx.ui.select("选择模型:", labels);
        if (!chosen) return;
        const model = models[labels.indexOf(chosen)];
        if (!model) return;
        const ok = await pi.setModel(model);
        ctx.ui.notify(
          ok ? `模型已切换到 ${chosen}` : `${chosen} 没有可用的 API key`,
          ok ? "info" : "error",
        );
        return;
      }

      const state = loadState();
      if (!Array.isArray(state.collapsed)) state.collapsed = [];
      const currentModel = ctx.model;
      const scopeKeys = new Set(ctx.scopedModels.map((scoped) => modelKey(scoped.model)));

      let categoryIndex = 0;
      let searchActive = false;
      let query = "";
      let selectedIndex = 0;
      let selectedRowKey: string | undefined;
      let lastModelKey: string | undefined;
      let lastProviderId: string | undefined;
      /** 本次会话内折叠的分类组（provider 折叠存盘，分类组不存）。 */
      const collapsedGroups = new Set<string>();
      let status = "";
      let rows: Row[] = [];
      let counts: Record<string, number> = {};
      let closed = false;

      let cachedWidth: number | undefined;
      let cachedLines: string[] | undefined;
      const invalidate = () => {
        cachedWidth = undefined;
        cachedLines = undefined;
      };

      const tierOf = (model: Model) => state.tiers[modelKey(model)];
      const isProviderCollapsed = (providerId: string) => state.collapsed.includes(providerId);

      /** 光标落在模型行上时记住模型与 provider，供折叠/展开后的定位使用。 */
      const syncCursorMemory = () => {
        const row = rows[selectedIndex];
        if (row?.kind === "model") {
          lastModelKey = row.key;
          lastProviderId = row.model.provider;
        }
      };

      const rebuild = () => {
        const category = CATEGORIES[categoryIndex];
        const all = modelsAvailable();
        counts = {};
        for (const entry of CATEGORIES) {
          counts[entry.id] = all.filter((model) => entry.matches(model, tierOf(model))).length;
        }
        let list = all.filter((model) => category.matches(model, tierOf(model)));
        if (query) {
          list = fuzzyFilter(list, query, (model) => `${modelKey(model)} ${model.name}`);
        }

        // provider 分组：当前模型的 provider 排最前，其余按名字。
        const providerIds = [...new Set(list.map((model) => model.provider))];
        providerIds.sort((a, b) => {
          if (currentModel && a === currentModel.provider) return -1;
          if (currentModel && b === currentModel.provider) return 1;
          return ctx.modelRegistry.getProviderDisplayName(a).localeCompare(
            ctx.modelRegistry.getProviderDisplayName(b),
          );
        });

        // 搜索时展开一切，避免"搜到了但被折叠藏着"。
        const ignoreCollapse = query.length > 0;
        const nextRows: Row[] = [];
        for (const providerId of providerIds) {
          const providerModels = list.filter((model) => model.provider === providerId);
          const collapsed = !ignoreCollapse && isProviderCollapsed(providerId);
          nextRows.push({
            kind: "provider",
            key: `p:${providerId}`,
            providerId,
            label: ctx.modelRegistry.getProviderDisplayName(providerId),
            count: providerModels.length,
            collapsed,
          });
          if (collapsed) continue;

          // 第二级：按 feature 分组。只有“组数 ≥2 且最大组 ≥2”才显示组头，
          // 避免小 provider / 搜索结果里每个模型都套一个组头的噪音。
          const buckets = new Map<GroupName, Model[]>();
          for (const model of providerModels) {
            const group = featureGroup(model);
            const bucket = buckets.get(group);
            if (bucket) bucket.push(model);
            else buckets.set(group, [model]);
          }
          const largestBucket = Math.max(0, ...[...buckets.values()].map((bucket) => bucket.length));
          const showGroupHeaders = buckets.size >= 2 && largestBucket >= 2;
          const groupNames = GROUP_ORDER.filter((name) => buckets.has(name));
          for (const groupName of groupNames) {
            const bucket = buckets.get(groupName) ?? [];
            const groupKey = `c:${providerId}/${groupName}`;
            const groupCollapsed =
              showGroupHeaders && !ignoreCollapse && collapsedGroups.has(groupKey);
            if (showGroupHeaders) {
              nextRows.push({
                kind: "category",
                key: groupKey,
                providerId,
                label: groupName,
                count: bucket.length,
                collapsed: groupCollapsed,
              });
            }
            if (groupCollapsed) continue;
            const sorted = [...bucket].sort((a, b) => {
              const tierDiff = (tierOf(a) ?? 9) - (tierOf(b) ?? 9);
              if (tierDiff !== 0) return tierDiff;
              return a.id.localeCompare(b.id);
            });
            for (const model of sorted) {
              nextRows.push({
                kind: "model",
                key: modelKey(model),
                model,
                tier: tierOf(model),
                current: currentModel
                  ? model.provider === currentModel.provider && model.id === currentModel.id
                  : false,
                inScope: scopeKeys.has(modelKey(model)),
              });
            }
          }
        }
        rows = nextRows;

        // 光标复位：优先原 key → 再退到它所属的 provider 头 → 最后夹紧。
        let index = selectedRowKey ? rows.findIndex((row) => row.key === selectedRowKey) : -1;
        if (index < 0 && lastProviderId) {
          index = rows.findIndex(
            (row) => row.kind === "provider" && row.providerId === lastProviderId,
          );
        }
        if (index < 0) index = Math.min(selectedIndex, Math.max(0, rows.length - 1));
        selectedIndex = index;
        selectedRowKey = rows[selectedIndex]?.key;
        syncCursorMemory();
      };

      const refreshCatalog = async (force: boolean, silent = false) => {
        if (!silent) status = "刷新模型目录…";
        invalidate();
        tuiRef.requestRender();
        try {
          const result = await ctx.modelRegistry.refresh({ force });
          if (closed) return;
          const firstError = [...result.errors.entries()][0];
          status = firstError
            ? `刷新失败 ${firstError[0]}: ${firstError[1].message}`
            : result.aborted
              ? "刷新超时，保留已有目录"
              : force
                ? "目录已刷新"
                : status;
        } catch (error) {
          if (closed) return;
          status = `刷新失败: ${error instanceof Error ? error.message : String(error)}`;
        }
        rebuild();
        invalidate();
        tuiRef.requestRender();
      };

      // 渲染时需要 tui 引用；先占位，custom() 工厂里赋值。
      let tuiRef: { requestRender: () => void } = { requestRender: () => {} };

      const setCategory = (index: number) => {
        categoryIndex = (index + CATEGORIES.length) % CATEGORIES.length;
        rebuild();
      };

      const cursorRow = () => rows[selectedIndex];

      // 由 custom() 工厂赋值；activateCursor 在工厂外也能安全调用。
      let finish: (model: Model | undefined) => void = () => {};

      const cycleTier = () => {
        const row = cursorRow();
        if (!row || row.kind !== "model") {
          status = "光标要停在模型行上才能分层";
          return;
        }
        const current = state.tiers[row.key];
        const next: Tier | undefined = current === undefined ? 1 : current === 1 ? 2 : current === 2 ? 3 : undefined;
        if (next === undefined) delete state.tiers[row.key];
        else state.tiers[row.key] = next;
        const saveError = saveState(state);
        status = saveError ?? `${row.key} → ${next ? `T${next}` : "未分层"}`;
        rebuild();
        updateModelStatus(ctx);
      };

      const clearTier = () => {
        const row = cursorRow();
        if (!row || row.kind !== "model") {
          status = "光标要停在模型行上才能清除分层";
          return;
        }
        if (!(row.key in state.tiers)) {
          status = `${row.key} 没有分层`;
          return;
        }
        delete state.tiers[row.key];
        const saveError = saveState(state);
        status = saveError ?? `${row.key} → 未分层`;
        rebuild();
        updateModelStatus(ctx);
      };

      const toggleProvider = (providerId: string) => {
        const index = state.collapsed.indexOf(providerId);
        if (index >= 0) state.collapsed.splice(index, 1);
        else state.collapsed.push(providerId);
        const saveError = saveState(state);
        if (saveError) status = saveError;
        rebuild();
      };

      const toggleGroup = (groupKey: string) => {
        if (collapsedGroups.has(groupKey)) collapsedGroups.delete(groupKey);
        else collapsedGroups.add(groupKey);
        rebuild();
      };

      const expandAllProviders = () => {
        state.collapsed = [];
        collapsedGroups.clear();
        const saveError = saveState(state);
        status = saveError ?? "已展开全部分组";
        rebuild();
      };

      /** 把 T1 层写进 settings.json 的 enabledModels（pi 的常用 scope）。 */
      const writeScope = () => {
        const t1 = Object.entries(state.tiers)
          .filter(([, tier]) => tier === 1)
          .map(([key]) => key)
          .sort();
        if (t1.length === 0) {
          status = "还没有 T1：按 t 把常用模型分到 T1";
          return;
        }
        const previous = pi.getSettings().enabledModels?.length ?? 0;
        const error = patchGlobalSettings({ enabledModels: t1 });
        status =
          error ??
          `T1 的 ${t1.length} 个模型已写入 enabledModels（原 ${previous} 个）· 重启 pi 生效`;
        updateModelStatus(ctx);
      };

      const setDefaultModel = () => {
        const row = cursorRow();
        if (!row || row.kind !== "model") {
          status = "光标要停在模型行上才能设默认";
          return;
        }
        const error = patchGlobalSettings({
          defaultProvider: row.model.provider,
          defaultModel: row.model.id,
        });
        status = error ?? `默认模型 → ${row.key} · 新会话生效`;
      };

      const moveSelection = (delta: number) => {
        if (rows.length === 0) return;
        selectedIndex = (selectedIndex + delta + rows.length) % rows.length;
        selectedRowKey = rows[selectedIndex]?.key;
        syncCursorMemory();
      };

      const activateCursor = (): boolean => {
        const row = cursorRow();
        if (!row) return true;
        if (row.kind === "provider") {
          toggleProvider(row.providerId);
          return false; // 保持打开状态，不结束交互
        }
        if (row.kind === "category") {
          toggleGroup(row.key);
          return false;
        }
        finish(row.model);
        return true;
      };

      rebuild();

      // 打开时后台做一次常规刷新（非强制），完成后刷新列表；组件关了就丢弃结果。
      void refreshCatalog(false, true);

      const result = await ctx.ui.custom<Model | undefined>(
        (tui, theme, keybindings, done) => {
          tuiRef = tui;
          let finished = false;
          finish = (model: Model | undefined) => {
            if (finished) return;
            finished = true;
            closed = true;
            done(model);
          };

          const tabLine = () => {
            const parts = CATEGORIES.map((category, index) => {
              const label =
                TIER_CATEGORIES.has(category.id) || category.id === "all"
                  ? `${category.label}(${counts[category.id] ?? 0})`
                  : category.label;
              return index === categoryIndex ? theme.fg("accent", label) : theme.fg("muted", label);
            });
            return `分类: ${parts.join(theme.fg("dim", " · "))}`;
          };

          const searchLine = () =>
            searchActive
              ? `搜索: ${query}${theme.fg("dim", "_")}`
              : theme.fg("dim", "搜索: 按 / 开始");

          const helpLines = () => [
            theme.fg("dim", "Enter 切换/折叠 · Tab 分类 · t 分层 · x 清除 · o 全展开 · / 搜索"),
            theme.fg(
              "dim",
              "A 把 T1 写入常用(enabledModels) · d 设默认 · r 刷新目录 · Esc 退出",
            ),
          ];

          const rowLine = (row: Row, index: number, width: number): string => {
            const selected = index === selectedIndex;
            if (row.kind === "provider") {
              const arrow = row.collapsed ? "▶ " : "▼ ";
              const text =
                `${arrow}${row.providerId} ` +
                theme.fg("dim", `[${row.label}] (${row.count})`);
              return selected ? theme.fg("accent", text) : theme.fg("muted", text);
            }
            if (row.kind === "category") {
              const arrow = row.collapsed ? "▶ " : "▼ ";
              const text = `  ${arrow}${row.label} (${row.count})`;
              return theme.fg(selected ? "accent" : "dim", text);
            }
            const marker = selected ? "→ " : "  ";
            const currentMark = row.current ? theme.fg("accent", "✓ ") : "  ";
            const tierMark = row.tier
              ? theme.fg(row.tier === 1 ? "accent" : row.tier === 2 ? "muted" : "dim", `T${row.tier} `)
              : "  ";
            const scopeMark = row.inScope ? theme.fg("success", "·scope ") : "";
            const providerName = ctx.modelRegistry.getProviderDisplayName(row.model.provider);
            const meta = `${formatContext(row.model.contextWindow)} ${formatCost(row.model)}`;
            const line =
              `    ${marker}${currentMark}${tierMark}` +
              (selected ? theme.fg("accent", row.key) : row.key) +
              " " +
              theme.fg("dim", `[${providerName}] `) +
              `${meta} ${scopeMark}`;
            return truncateToWidth(line, width);
          };

          return {
            render(width: number): string[] {
              if (cachedLines && cachedWidth === width) return cachedLines;
              cachedWidth = width;
              const separator = theme.fg("dim", "─".repeat(Math.max(1, Math.min(width, 120))));
              const lines: string[] = [];
              lines.push(
                `${theme.fg("accent", "模型管理器")} ${theme.fg("dim", `当前: ${currentModel ? modelKey(currentModel) : "无"}`)}`,
              );
              lines.push(tabLine());
              lines.push(searchLine());
              lines.push(separator);

              const startIndex = Math.max(
                0,
                Math.min(selectedIndex - Math.floor(MAX_VISIBLE / 2), rows.length - MAX_VISIBLE),
              );
              if (rows.length === 0) {
                lines.push(theme.fg("muted", "  没有匹配的模型"));
              }
              for (
                let index = startIndex;
                index < Math.min(startIndex + MAX_VISIBLE, rows.length);
                index++
              ) {
                const row = rows[index];
                if (!row) continue;
                lines.push(rowLine(row, index, width));
              }

              lines.push(separator);
              lines.push(
                theme.fg(
                  "dim",
                  `  行 ${rows.length === 0 ? 0 : selectedIndex + 1}/${rows.length}` +
                    (rows.length > MAX_VISIBLE
                      ? ` · 窗口 ${startIndex + 1}-${Math.min(startIndex + MAX_VISIBLE, rows.length)}`
                      : ""),
                ),
              );
              lines.push(...helpLines());
              if (status) lines.push(theme.fg("success", `  ${status}`));
              cachedLines = lines.map((line) => truncateToWidth(line, width));
              return cachedLines;
            },
            handleInput(data: string): void {
              // Shift+Tab 在多数终端里是 ESC [ Z。
              if (data === "\x1b[Z") {
                setCategory(categoryIndex - 1);
                invalidate();
                tui.requestRender();
                return;
              }
              const page = getSelectPageIndex(
                keybindings,
                data,
                selectedIndex,
                rows.length,
                MAX_VISIBLE,
              );
              if (keybindings.matches(data, "tui.select.up")) {
                moveSelection(-1);
              } else if (keybindings.matches(data, "tui.select.down")) {
                moveSelection(1);
              } else if (page !== undefined) {
                selectedIndex = page;
                selectedRowKey = rows[selectedIndex]?.key;
                syncCursorMemory();
              } else if (keybindings.matches(data, "tui.select.confirm")) {
                const doneHere = activateCursor();
                if (doneHere) return;
              } else if (keybindings.matches(data, "tui.select.cancel")) {
                if (searchActive) {
                  searchActive = false;
                  query = "";
                  rebuild();
                } else {
                  finish(undefined);
                  return;
                }
              } else if (keybindings.matches(data, "tui.input.tab")) {
                setCategory(categoryIndex + 1);
              } else if (searchActive) {
                if (keybindings.matches(data, "tui.editor.deleteCharBackward")) {
                  query = query.slice(0, -1);
                  rebuild();
                } else if (/^[\x20-\x7e]$/.test(data)) {
                  query += data;
                  rebuild();
                } else {
                  return;
                }
              } else if (data === "/") {
                searchActive = true;
              } else if (data === "t") {
                cycleTier();
              } else if (data === "x") {
                clearTier();
              } else if (data === "o") {
                expandAllProviders();
              } else if (data === "A") {
                writeScope();
              } else if (data === "d") {
                setDefaultModel();
              } else if (data === "r") {
                void refreshCatalog(true);
                return;
              } else {
                return;
              }
              invalidate();
              tui.requestRender();
            },
            invalidate,
          };
        },
        { blocked: { kind: "question", message: "选择模型" } },
      );

      if (result) {
        const ok = await pi.setModel(result);
        ctx.ui.notify(
          ok ? `模型已切换到 ${modelKey(result)}` : `${modelKey(result)} 没有可用的 API key`,
          ok ? "info" : "error",
        );
      }
    },
  });
}
