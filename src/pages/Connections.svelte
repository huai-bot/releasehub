<script lang="ts">
  import type { AgentIntegration, RuntimeInfo, Settings } from '../lib/types';
  import AiConnection from '../components/AiConnection.svelte';
  import AppCommands from '../components/AppCommands.svelte';
  import type { AppCommand } from '../lib/app-command';
  let { settings, runtime, busy, preview, onsave, onintegration, oncopy, onexecute }: {
    settings: Settings; runtime: RuntimeInfo; busy: boolean; preview: boolean; onexecute: (command: AppCommand) => Promise<string>;
    onsave: (changes: Partial<Settings>) => void; onintegration: () => Promise<AgentIntegration | null>; oncopy: (text: string) => void;
  } = $props();
</script>

<div class="page-heading"><h1>AI 连接</h1></div>
<div class="settings-layout">
  <AppCommands {busy} {preview} {onexecute} />
  <section class="surface settings-section" aria-labelledby="builtin-heading"><div class="settings-heading"><h2 id="builtin-heading">内置阅读助手</h2></div><div class="setting-row"><div><strong>翻译与问答</strong><p>接入本机模型或兼容服务，在阅读时切换原文、译文，或询问 AI。</p></div><button class="button secondary small" onclick={() => window.dispatchEvent(new Event('releasehub:assistant-settings'))}>翻译设置</button></div></section>
  <AiConnection {settings} {runtime} {busy} {preview} {onsave} {onintegration} {oncopy} /></div>
