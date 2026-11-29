<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { askModel, settingsEvent } from '../lib/assistant';
  import { commandSummary, instructionForCommand, parseCommandReply, validateCommand, type AppCommand } from '../lib/app-command';
  import { readableError } from '../lib/ui';
  import Icon from './Icon.svelte';
  let { busy, preview, onexecute }: { busy: boolean; preview: boolean; onexecute: (command: AppCommand) => Promise<string> } = $props();
  let draft = $state(''), mode = $state<'ai'|'find'>('ai'), phase = $state<'idle'|'planning'|'running'>('idle');
  let proposed = $state.raw<AppCommand | null>(null), result = $state(''), error = $state('');
  let field: HTMLInputElement, generation = 0;
  const summary = $derived(proposed ? commandSummary(proposed) : null);
  function clear() { ++generation; proposed = null; phase = 'idle'; result = ''; error = ''; }
  function shortcut(command: AppCommand) { clear(); mode = 'ai'; draft = ''; proposed = command; }
  async function find() { clear(); mode = 'find'; draft = ''; await tick(); field.focus(); }
  async function propose(event: SubmitEvent) {
    event.preventDefault(); if (!draft.trim() || busy || phase !== 'idle') return;
    clear(); const token = generation;
    try {
      if (mode === 'find') { proposed = validateCommand({action:'find',query:draft}); return; }
      if (preview) throw new Error('界面预览可试用下方快捷命令。用自己的话生成命令，请在桌面版连接模型。');
      phase = 'planning'; const reply = await askModel(instructionForCommand(draft));
      if (token === generation) proposed = parseCommandReply(reply);
    } catch (reason) { if (token === generation) error = readableError(reason); }
    finally { if (token === generation) phase = 'idle'; }
  }
  async function execute() {
    if (!proposed || busy || phase !== 'idle') return;
    const command = proposed, token = ++generation; proposed = null; phase = 'running'; error = ''; result = '';
    try { const message = await onexecute(command); if (token === generation) { result = message; draft = ''; mode = 'ai'; } }
    catch (reason) { if (token === generation) error = readableError(reason); }
    finally { if (token === generation) phase = 'idle'; }
  }
  onDestroy(() => { ++generation; });
</script>
<section class="surface settings-section command-panel" aria-labelledby="commands-heading">
  <div class="settings-heading"><div><h2 id="commands-heading">应用内命令</h2><p>用一句话管理资源。先核对操作，再决定是否执行。</p></div><button type="button" class="button secondary small" onclick={() => window.dispatchEvent(new Event(settingsEvent))}><Icon name="sliders" size={15} />模型设置</button></div>
  <form class="compose" onsubmit={propose}>
    <label for="command-request">{mode === 'find' ? '资源关键词' : '告诉 AI 要做什么'}</label>
    <div class="command-input"><input id="command-request" bind:this={field} bind:value={draft} oninput={() => { if (phase !== 'running') clear(); }} maxlength={mode === 'find' ? 120 : 1000} placeholder={mode === 'find' ? '输入软件或文件名' : '例如：订阅 huai-bot/releasehub'} autocomplete="off" disabled={phase === 'running'} /><button type="submit" class="button primary" disabled={!draft.trim() || phase !== 'idle' || busy}>{phase === 'planning' ? '正在生成…' : '预览命令'}</button></div>
  </form>
  <div class="shortcuts" role="group" aria-label="快捷命令"><span>快捷命令</span><button type="button" disabled={phase === 'running' || busy} onclick={() => shortcut({action:'check_updates'})}>检查全部更新</button><button type="button" disabled={phase === 'running' || busy} onclick={() => shortcut({action:'theme',theme:'dark'})}>切换深色外观</button><button type="button" disabled={phase === 'running' || busy} onclick={find}>查找资源</button></div>
  {#if summary}
    <div class="proposal"><div aria-live="polite"><span class="field-hint">待执行</span><h3>{summary.title}</h3><p>{summary.detail}</p></div><div class="proposal-actions"><button class="button secondary small" onclick={clear}>取消</button><button class="button primary small" disabled={busy} onclick={execute}><Icon name="play" size={14} />执行命令</button></div></div>
  {/if}
  {#if phase === 'planning'}<div class="feedback" role="status">模型正在整理操作。<button class="text-button" onclick={clear}>取消生成</button></div>{:else if phase === 'running'}<p class="feedback" role="status">正在执行命令…</p>{:else if result}<p class="feedback" role="status">{result}</p>{/if}
  {#if error}<p class="field-error" role="alert">{error}</p>{/if}
</section>
<style>
  .command-panel{min-width:0}.settings-heading{align-items:flex-start}.settings-heading p{line-height:1.6}.compose label{display:block;margin-bottom:7px;font-weight:600;font-size:13px}.command-input,.shortcuts,.proposal-actions{display:flex;align-items:center;gap:8px}.command-input input{min-width:0;flex:1;font-size:14px}.command-input>.button{flex:none}.shortcuts{margin-top:12px;flex-wrap:wrap;gap:6px 12px}.shortcuts>span,.shortcuts button{font-size:12px;color:var(--subtle)}.shortcuts>span{color:var(--muted)}.shortcuts button{padding:5px 2px;text-decoration:underline;text-decoration-color:var(--hairline);text-underline-offset:4px}.shortcuts button:hover{color:var(--cobalt)}.proposal{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px 16px;margin-top:14px;padding-top:14px;border-top:1px solid var(--hairline)}.proposal>div:first-child{flex:1 1 230px;min-width:0}.proposal h3{margin:3px 0;font-size:15px;overflow-wrap:anywhere}.proposal p,.feedback{font-size:13px;color:var(--subtle);line-height:1.65}.feedback,.field-error{margin-top:12px}.proposal-actions{margin-left:auto}
</style>
