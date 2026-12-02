---
version: 1
slug: "src-pages-agent-svelte"
primary_target: "src/pages/Agent.svelte"
related_targets: ["src/components/AssistantSettings.svelte", "src/components/LocalOperations.svelte"]
---

# AI 助手

Scope: Operate. A desktop extension of the existing ReleaseHub workspace, replacing the old connections area. Windows minimum 960×640; default 1280×840.

## Direction contract

THESIS: 一个和资源库相连的对话工作台。结果和确认紧跟提出它的那轮对话，而不是分散在终端、弹窗和日志页里。

OWN-WORLD: 继承暖米白新拟物与对应深色主题。按键凸起、输入凹陷、开启和关键数据钴蓝；对话、结果与参数保持平整。圆点同时通过文字表述状态。

STORY: 先看见模型和当前权限，再提问。完全权限下直接执行支持的操作，只在缺少必要信息时提问。一次授权后可自动运行固定诊断；本机操作页显示用户亲自运行的命令、所选文件和实际结果。

FIRST VIEWPORT: 原侧栏右侧是对话：上方显示模型、权限和本机操作入口，下方是正文，底部固定输入区。权限面板可一次授权诊断；本机操作展开后以同一列呈现操作类型、命令或所选文件，以及独立回执。

FORM: seed: none (pinned). 用户指定沿用追新的新拟物，参考「Agent 智能体」，并要求可切换完全权限。旧外部接入整体移除。

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

不新增随包位图；继承现有视觉文档。
