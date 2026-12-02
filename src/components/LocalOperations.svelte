<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import Icon from './Icon.svelte';
  import { pickLocalFile, runLocal, stopLocal, type LocalFile, type LocalRequest, type LocalResult } from '../lib/local-operations';
  import { readableError } from '../lib/ui';

  let { preview, onbusy }: { preview: boolean; onbusy: (busy: boolean) => void } = $props();
  const modes = [
    { id: 'powershell', label: 'PowerShell', icon: 'code' },
    { id: 'script', label: '本机脚本', icon: 'notes' },
    { id: 'installer', label: '安装程序', icon: 'package' },
  ] as const;
  type Mode = typeof modes[number]['id'];
  let mode = $state<Mode>('powershell');
  let command = $state(''), path = $state(''), file = $state.raw<LocalFile | null>(null);
  let output = $state.raw<LocalResult | null>(null), error = $state('');
  let running = $state(false), picking = $state(false), stopping = $state(false), disposed = false;
  let editor = $state<HTMLTextAreaElement>();
  const blocked = $derived(running || picking || stopping);
  const status = $derived(!output ? '' : output.status === 'launched' ? '已打开安装向导'
    : output.status === 'stopped' ? '已停止 PowerShell' : output.status === 'timedOut' ? '运行超时，已停止 PowerShell'
    : output.exitCode === null ? '进程已退出' : `退出代码 ${output.exitCode}`);
  const failed = $derived(output?.status === 'timedOut' || (output?.status === 'exited' && output.exitCode !== 0));

  async function change(next: Mode) {
    if (blocked || next === mode) return;
    mode = next; output = null; error = ''; file = null; path = '';
    if (next === 'powershell') { await tick(); editor?.focus(); }
  }

  async function pick() {
    if (preview || blocked || mode === 'powershell') return;
    picking = true; onbusy(true); error = '';
    try {
      const choice = await pickLocalFile(mode);
      if (!disposed && choice) { file = choice; path = choice.path; output = null; }
    } catch (reason) { if (!disposed) error = readableError(reason); }
    finally { if (!disposed) { picking = false; onbusy(false); } }
  }

  async function run(event: SubmitEvent) {
    event.preventDefault();
    if (preview || blocked) return;
    let request: LocalRequest;
    if (mode === 'powershell') {
      if (!command.trim()) return;
      request = { kind: mode, command };
    } else {
      const entered = path.trim();
      if (!entered) return;
      if (file && entered === file.path) {
        request = { kind: mode, id: file.id };
        file = null;
        path = '';
      } else {
        request = { kind: mode === 'script' ? 'scriptPath' : 'installerPath', path: entered };
      }
    }
    running = true; onbusy(true); output = null; error = '';
    try {
      const result = await runLocal(request);
      if (!disposed) output = result;
    } catch (reason) { if (!disposed) error = readableError(reason); }
    finally { if (!disposed) { running = false; stopping = false; onbusy(false); } }
  }

  async function stop() {
    if (!running || stopping || mode === 'installer') return;
    stopping = true; error = '';
    try { await stopLocal(); }
    catch (reason) { if (!disposed && running) { error = readableError(reason); stopping = false; } }
  }

  onDestroy(() => { disposed = true; if (!preview && running && mode !== 'installer') void stopLocal().catch(() => {}); });
</script>

<section class="local-operations" aria-labelledby="local-operations-title" data-rh-no-translate>
  <header class="local-heading">
    <h2 id="local-operations-title">本机操作</h2>
    <p>在追新里运行自己的命令、脚本或安装器。内容和输出不会自动发送给模型。</p>
  </header>
  <div class="local-modes" role="group" aria-label="操作类型">
    {#each modes as item (item.id)}
      <button type="button" class="button" aria-pressed={mode === item.id} disabled={blocked} onclick={() => void change(item.id)}><Icon name={item.icon} size={16} />{item.label}</button>
    {/each}
  </div>

  <form class="local-form" onsubmit={run}>
    {#if mode === 'powershell'}
      <label for="local-command">PowerShell 命令</label>
      <textarea id="local-command" rows="4" maxlength="4000" bind:this={editor} bind:value={command} disabled={blocked} spellcheck="false" autocomplete="off" placeholder="例如：Get-Date" aria-describedby="local-input-note"></textarea>
      <p id="local-input-note">以当前 Windows 用户权限运行，最多 2 分钟。相对路径从追新的本机工作目录开始；停止只结束当前 PowerShell 进程。</p>
    {:else}
      <label for="local-file-path">{mode === 'script' ? 'PowerShell 脚本 (.ps1)' : 'Windows 安装程序 (.exe / .msi)'}</label>
      <div class="local-file-row">
        <input id="local-file-path" type="text" bind:value={path} oninput={() => { file = null; }} disabled={blocked} maxlength="4096" spellcheck="false" autocomplete="off" placeholder="选择文件，或粘贴完整的本机路径" aria-describedby="local-file-note" />
        <button type="button" class="button" disabled={preview || blocked} onclick={() => void pick()}><Icon name="folder" size={16} />{picking ? '正在选择…' : '选择文件'}</button>
      </div>
      <p id="local-file-note">{mode === 'script' ? '从脚本所在目录运行，遵循本机 PowerShell 的脚本执行策略。' : '打开指定安装器的向导，不记录为已安装。Windows 仍可要求管理员授权。'}</p>
    {/if}
    <div class="local-actions">
      {#if preview}<span>界面预览 · 不执行本机操作</span>{/if}
      {#if running && mode !== 'installer'}
        <button type="button" class="button" disabled={stopping} onclick={() => void stop()}><Icon name="cancel" size={16} />{stopping ? '正在停止…' : '停止 PowerShell'}</button>
      {:else}
        <button type="submit" class="button primary" disabled={preview || blocked || !(mode === 'powershell' ? command.trim() : path.trim())}><Icon name="play" size={16} />{running ? '正在打开…' : mode === 'installer' ? '打开安装向导' : mode === 'script' ? '运行脚本' : '运行命令'}</button>
      {/if}
    </div>
  </form>

  <section class="local-output" aria-labelledby="local-output-title" aria-busy={running}>
    <div class="output-title"><h3 id="local-output-title">运行结果</h3>{#if status}<span class:failed>{status}</span>{/if}</div>
    {#if error}
      <p class="local-error" role="alert"><Icon name="alert" size={16} />{error}</p>
    {/if}
    {#if running}<p role="status">{stopping ? '正在停止当前 PowerShell 进程。' : mode === 'installer' ? '正在打开安装向导。' : '正在运行，结束后显示输出。'}</p>
    {:else if output}
      <div role="status" class="local-result">
        {#if output.status === 'launched'}<p>请在安装向导中继续。追新没有更改已安装版本记录。</p>{/if}
        {#if output.stdout}<div class="output-block"><h4>标准输出</h4><pre>{output.stdout}</pre></div>{/if}
        {#if output.stderr}<div class="output-block"><h4>错误输出</h4><pre>{output.stderr}</pre></div>{/if}
        {#if output.truncated}<p>仅显示前 24 KiB 的各路输出；未完整读取的部分可能省略。</p>{/if}
        {#if output.status !== 'launched' && !output.stdout && !output.stderr}<p>没有输出。</p>{/if}
      </div>
    {:else if !error}<p>尚未运行任何操作。</p>{/if}
  </section>
</section>

<style>
  .local-operations { min-width:0; max-width:850px; padding:2px 10px 24px 3px; }
  .local-heading h2 {   font-size:22px; line-height:1.4; color:var(--heading); margin:0 0 4px; }
  .local-heading p,.local-form p,.local-actions span,.local-output p { font-size:13px; line-height:1.6; color:var(--muted); }
  .local-modes { display:flex; flex-wrap:wrap; gap:12px; margin:16px 0 19px; }
  .local-form { display:grid; gap:8px; min-width:0; }
  .local-form label { font-size:14px; font-weight:600; color:var(--heading); }
  .local-form textarea { width:100%; min-height:92px; max-height:250px; padding:12px; resize:vertical; font:13px/1.55 'Cascadia Mono',Consolas,monospace; caret-color:var(--cobalt); }
  .local-form textarea::placeholder,.local-file-row input::placeholder { color:var(--muted); opacity:1; }
  .local-file-row,.local-actions,.output-title { display:flex; align-items:center; justify-content:space-between; gap:12px; }
  .local-file-row input { flex:1; min-width:0; min-height:40px; font-size:13px; caret-color:var(--cobalt); }
  .local-file-row button,.local-actions button { flex:none; }
  .local-actions { margin-top:6px; }
  .local-actions button { margin-left:auto; }
  .local-output { margin-top:20px; padding-top:14px; border-top:1px solid var(--hairline); }
  .output-title { margin-bottom:7px; }
  .output-title h3 { font-size:15px; color:var(--heading); }
  .output-title span { font-size:13px; font-variant-numeric:tabular-nums; color:var(--cobalt); }
  .output-title span.failed,.local-output p.local-error { color:var(--danger); }
  .local-error { display:flex; align-items:flex-start; gap:7px; overflow-wrap:anywhere; }
  .local-error :global(svg) { flex:none; margin-top:2px; }
  .local-result { display:grid; gap:8px; min-width:0; }
  .output-block h4 { font-size:12px; font-weight:600; color:var(--muted); margin:0 0 5px; }
  .output-block pre { font:13px/1.55 'Cascadia Mono',Consolas,monospace; white-space:pre-wrap; overflow-wrap:anywhere; unicode-bidi:plaintext; margin:0; padding:8px 0; border-top:1px solid var(--hairline); }
  @media (forced-colors:active) { .local-form textarea { border:1px solid CanvasText; } }
</style>
