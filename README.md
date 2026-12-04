# pi-models-ui

Pi 扩展：`/models` —— 按 **provider → 模型分类** 两级分层的模型选择与管理器，外加常驻状态栏。

## 安装

```bash
pi install npm:pi-models-ui
```

然后 `/reload`（或重启 pi），输入 `/models`。

> 建议同时安装 [pi-siliconflow](https://www.npmjs.com/package/pi-siliconflow)（`/login siliconflow`），
> 管理器对 siliconflow 的模型同样适用；没有它也能管其它 provider 的模型。

## 列表结构（可折叠）

```
▼ siliconflow [SiliconFlow] (38)          ← 第一级：provider，Enter 折叠（状态存盘）
  ▼ 推理 (21)                             ← 第二级：该 provider 内的模型分类（自动算）
      siliconflow/deepseek-ai/DeepSeek-V4-Pro …
  ▼ 视觉 (6) …
```

- 第二级分组规则（按优先级只归一类）：`免费 → 视觉 → 推理 → 长文(≥256K) → 其他`
- 组数 ≥2 且最大组 ≥2 才显示组头（避免小分组刷屏）
- 搜索时自动展开全部分组，避免"搜到但被折叠藏着"

## 按键

| 按键 | 作用 |
|---|---|
| `↑ ↓` / `PageUp PageDown` | 在行间移动（分组头也是行） |
| `Enter` | 模型行=切换模型；分组头=展开/折叠 |
| `Tab` / `Shift+Tab` | 顶部筛选：全部 · T1 · T2 · T3 · 未分层 · 免费 · 视觉 · 推理 · 长文 |
| `t` | 分层循环 无→T1→T2→T3→无（T1=日常主力，T2=备选，T3=特殊） |
| `x` | 清除选中模型的分层 |
| `o` | 展开全部分组 |
| `A` | 把 T1 层写入 settings.json 的 `enabledModels`（= pi 常用 scope，重启生效） |
| `d` | 设为默认模型（新会话生效） |
| `r` | 强制刷新模型目录 |
| `/` | 搜索（fuzzy） |
| `Esc` | 退出搜索 / 关闭 |

## 状态栏

输入框上方常驻两行：

```
siliconflow/deepseek-ai/DeepSeek-V4-Pro T1 scope
1.0M ctx · $1.67/M · $5.00/M · thinking high
```

切模型（`/model`、`Ctrl+P`）、改思考级别、`t/x/A` 后自动刷新；print 模式不显示。

## 数据文件

- 分层与折叠状态：`~/.pi/agent/model-manager.json`（`{ "tiers": {...}, "collapsed": [...] }`）
- `A`/`d` 用"读-改-写" 只改 settings.json 的 `enabledModels` / `defaultProvider` / `defaultModel`，
  不会动其它设置；写完建议重启 pi（期间用内置 `/scoped-models` 保存可能用旧值覆盖）

## License

MIT