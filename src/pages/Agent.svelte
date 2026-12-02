<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import LocalOperations from '../components/LocalOperations.svelte';
  import Toggle from '../components/Toggle.svelte';
  import { getLocalDiagnostics, setLocalDiagnostics } from '../lib/local-operations';
  import { emptyModel, modelChangedEvent, readModel, settingsEvent } from '../lib/assistant';
  import { getPermission, setPermission, stepAssistant, stopAssistant, type AssistantOutcome, type AssistantPermission, type AssistantReceipt, type AssistantStep } from '../lib/assistant-workspace';
  import { readableError } from '../lib/ui';

  let { preview, active }: { preview: boolean; active: boolean } = $props();
  type Entry = { key: number; kind: 'user' | 'reply' | 'notice'; text: string } | { key: number; kind: 'receipt'; receipt: AssistantReceipt };
  type Pending = Extract<AssistantOutcome, { status: 'confirm' }>;
  const modes = [
    { id: 'readOnly', label: '仅查询', detail: '查看资源库、已保存的版本和下载状态。' },
    { id: 'confirm', label: '操作前确认', detail: '更改记录、检查更新或加入下载前，先让你核对。' },
    { id: 'full', label: '完全权限', detail: '直接执行支持的操作，只在缺少信息时提问。' },
  ] as const;
  const prompts = [
    { label: '看看有哪些更新', request: '查一下资源库里有哪些软件可更新，列出本机和最新版本。', icon: 'updates' },
    { label: '查找 FFmpegFreeUI', request: '查找 FFmpegFreeUI，并告诉我它的本机版本。', icon: 'search' },
    { label: '检查全部更新', request: '检查全部更新，不下载。', icon: 'refresh' },
  ] as const;
  const sampleOperation = { title: '检查全部更新', detail: '向 GitHub 检查已订阅的项目，不自动下载或安装。' };

  let model = $state({ ...emptyModel });
  let permission = $state<AssistantPermission>('confirm');
  let draft = $state(''), entries = $state.raw<Entry[]>([]), error = $state(''), configError = $state('');
  let loading = $state(true), running = $state(false), stopping = $state(false), saving = $state(false);
  let permissionsOpen = $state(false), unlock = $state(false), nearEnd = $state(true);
  let pending = $state.raw<Pending | null>(null);
  let diagnostics = $state(false);
  let localOpen = $state(false), localVisited = $state(false), localBusy = $state(false);
  let transcript: HTMLDivElement, modeButton: HTMLButtonElement;
  let composer = $state<HTMLTextAreaElement>();
  let sequence = 0, configRequest = 0, disposed = false;
  let stopRequested = $state(false);
  let unlockButton = $state<HTMLButtonElement>();
  let operated = false;
  const mode = $derived(modes.find(item => item.id === permission) ?? modes[1]);
  const configured = $derived(Boolean(model.model));
  const usable = $derived(!loading && (preview || configured) && !configError);

  async function load() {
    const revision = ++configRequest;
    loading = true; configError = '';
    try {
      const [next, access] = preview
        ? [{ ...emptyModel, model: '示例模型' }, 'confirm' as const]
        : await Promise.all([readModel(), getPermission()]);
      const allowed = !preview && access === 'full' ? await getLocalDiagnostics() : false;
      if (!disposed && revision === configRequest) { model = next; permission = access; diagnostics = allowed; }
    } catch (reason) { if (!disposed && revision === configRequest) configError = readableError(reason); }
    finally { if (!disposed && revision === configRequest) loading = false; }
  }
  onMount(() => {
    void load();
    const changed = () => { void (async () => {
      try { if (!preview) await stopAssistant(true); }
      catch (reason) { configError = readableError(reason); return; }
      pending = null; entries = []; unlock = false; error = '';
      await load();
    })(); };
    window.addEventListener(modelChangedEvent, changed);
    return () => {
      disposed = true; stopRequested = true;
      if (!preview && (running || pending)) void stopAssistant().catch(() => {});
      window.removeEventListener(modelChangedEvent, changed);
    };
  });

  $effect(() => {
    if (!active) untrack(() => { if ((running || pending) && !stopRequested && !stopping) void halt(); });
  });

  function switchLocal() {
    if (running || stopping || saving || pending || localBusy) return;
    localOpen = !localOpen;
    if (localOpen) { localVisited = true; permissionsOpen = false; unlock = false; }
  }

  function modelSettings() { window.dispatchEvent(new CustomEvent(settingsEvent, { detail: { modelOnly: true } })); }
  function scrollStatus() { nearEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 70; }
  async function latest(force = false) {
    if (!force && !nearEnd) return;
    await tick();
    if (transcript && !disposed) { transcript.scrollTop = transcript.scrollHeight; nearEnd = true; }
  }
  function add(kind: 'user' | 'reply' | 'notice', text: string) {
    entries = [...entries.slice(-119), { key: ++sequence, kind, text }];
    void latest(kind === 'user');
  }
  function addReceipt(receipt: AssistantReceipt) {
    operated = true;
    entries = [...entries.slice(-119), { key: ++sequence, kind: 'receipt', receipt }];
    void latest();
  }
  function choosePrompt(text: string) { draft = text; composer?.focus(); }

  function simulate(request: AssistantStep): AssistantOutcome {
    if (request.step === 'resolve') return { status: 'stopped', receipt: { operation: sampleOperation, ok: false, message: request.approved ? '界面预览未检查 GitHub，也没有更改资源库。' : '已拒绝，操作未执行。' } };
    if (request.step === 'send' && request.text.includes('检查全部')) {
      if (permission === 'confirm') return { status: 'confirm', id: 'sample', operation: sampleOperation };
      return { status: 'reply', text: permission === 'full' ? '完全权限下会直接检查。当前是界面预览，没有向 GitHub 发起请求。' : '当前仅查询已保存的资源。' };
    }
    return { status: 'reply', text: '示例记录：FFmpegFreeUI 本机版本 6.5.0，资源库保存的发行版本 6.5.1。桌面版连接模型后会读取实际资源库。' };
  }

  async function run(initial: AssistantStep) {
    if (running || stopping || saving || !usable || !active) return;
    running = true; stopRequested = false; error = ''; operated = false;
    let request = initial;
    try {
      for (;;) {
        const result = preview ? simulate(request) : await stepAssistant(request);
        if (disposed) return;
        if (result.status === 'continue') {
          addReceipt(result.receipt);
          if (stopRequested) { add('notice', '已停止后续步骤。'); break; }
          request = { step: 'continue' };
          continue;
        }
        if (result.status === 'confirm' && !stopRequested) {
          pending = result;
          await latest(true);
          break;
        }
        if (result.status === 'reply' && !stopRequested) add('reply', result.text);
        else if (result.status === 'stopped' && result.receipt) addReceipt(result.receipt);
        else add('notice', '已停止后续步骤。');
        break;
      }
    } catch (reason) {
      if (!disposed) {
        error = stopRequested ? '' : readableError(reason);
        if (initial.step === 'send' && !operated && !stopRequested && !draft) draft = initial.text;
        if (stopRequested) add('notice', '已停止后续步骤。');
      }
    } finally { if (!disposed) running = false; }
  }
  function send(event?: SubmitEvent) {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || !usable || running || stopping || pending || saving || !active) return;
    draft = ''; add('user', text); void run({ step: 'send', text });
  }
  function enter(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); send(); }
  }
  function resolve(approved: boolean) {
    if (!pending || running || stopping || saving) return;
    const id = pending.id; pending = null;
    void run({ step: 'resolve', id, approved });
  }
  async function halt(reset = false) {
    if (stopping || saving || (reset && running)) return;
    stopRequested = true; stopping = true; error = '';
    try {
      if (!preview) await stopAssistant(reset);
      const wasPending = pending !== null;
      pending = null;
      if (reset) { entries = []; draft = ''; nearEnd = true; }
      else if (wasPending && !running) add('notice', '已停止，待确认操作未执行。');
    } catch (reason) { error = readableError(reason); }
    finally { stopping = false; }
  }
  async function change(next: AssistantPermission, acknowledged = false) {
    if (!usable || saving || running || stopping) return;
    if (next === permission) { unlock = false; return; }
    if (next === 'full' && !acknowledged) {
      unlock = true;
      await tick();
      unlockButton?.focus();
      return;
    }
    saving = true; error = '';
    try {
      permission = preview ? next : await setPermission(next, acknowledged);
      if (permission !== 'full' && diagnostics) { diagnostics = false; add('notice', '已关闭自动诊断，模型上下文已重置。'); }
      if (pending) add('notice', '权限已更改，先前待确认的操作已取消。');
      pending = null; unlock = false;
    } catch (reason) { error = readableError(reason); }
    finally { saving = false; }
  }
  async function changeDiagnostics() {
    if (!usable || permission !== 'full' || saving || running || stopping) return;
    saving = true; error = '';
    try {
      diagnostics = preview ? !diagnostics : await setLocalDiagnostics(!diagnostics);
      if (!diagnostics) add('notice', '已关闭自动诊断，模型上下文已重置。');
    } catch (reason) { error = readableError(reason); }
    finally { saving = false; }
  }
  async function closePermissions() { permissionsOpen = false; unlock = false; await tick(); modeButton?.focus(); }
</script>

<section class="assistant-workspace" class:local-open={localOpen} aria-labelledby="assistant-workspace-title" data-rh-no-translate>
  <header class="assistant-heading">
    <div><h1 id="assistant-workspace-title">AI 助手</h1><p>查询发行、管理订阅，也能运行本机操作。</p></div>
    <button type="button" class="button assistant-reset" disabled={localOpen || running || stopping || saving || (!entries.length && !pending && !draft.trim())} onclick={() => void halt(true)}><Icon name="plus" size={16} />新建对话</button>
  </header>

  <div class="assistant-toolbar" aria-label="助手状态">
    <div class="model-status" title={model.model || undefined}><i class:ready={configured} aria-hidden="true"></i><span>{loading ? '正在读取模型配置' : configError ? '模型配置读取失败' : model.model || '未连接模型'}</span></div>
    <div class="assistant-toolbar-actions">
      <button type="button" class="button local-toggle" aria-pressed={localOpen} disabled={running || stopping || saving || !!pending || localBusy} onclick={switchLocal}><Icon name="code" size={16} />本机操作</button>
      <button type="button" class="text-button" disabled={running || stopping || saving || localBusy} onclick={modelSettings}><Icon name="settings" size={16} />模型设置</button>
      <button type="button" class="button permission-toggle" bind:this={modeButton} disabled={localOpen} aria-expanded={permissionsOpen} aria-controls="assistant-permissions" aria-pressed={permissionsOpen} onclick={() => { permissionsOpen = !permissionsOpen; if (!permissionsOpen) unlock = false; }}><Icon name="shield" size={16} /><span>{mode.label}</span><Icon name="chevronDown" size={14} /></button>
    </div>
  </div>

  {#if localVisited}<div class="local-work" hidden={!localOpen}><LocalOperations {preview} onbusy={value => { localBusy = value; }} /></div>{/if}

  <div class="assistant-body" hidden={localOpen} class:with-permissions={permissionsOpen}>
    <div class="thread-shell">
      <div class="thread" role="log" aria-label="助手对话" aria-live="polite" bind:this={transcript} onscroll={scrollStatus}>
        {#if !entries.length}
          <div class="assistant-intro">
            <Icon name="agent" size={33} strokeWidth={1.55} />
            <h2>{configured ? '想处理什么？' : '先连接你的模型'}</h2>
            <p>{configured ? '可以先问追新记录了哪些版本，再决定要不要检查或下载。' : '填写 OpenAI 兼容地址和模型名称。本机模型也可以使用。'}</p>
            {#if configured}
              <div class="assistant-prompts" role="group" aria-label="示例提问">{#each prompts as prompt}<button type="button" class="button" onclick={() => choosePrompt(prompt.request)}><Icon name={prompt.icon} size={16} />{prompt.label}<Icon name="arrowRight" size={14} /></button>{/each}</div>
            {:else}<button type="button" class="button primary" onclick={modelSettings} disabled={loading}><Icon name="settings" size={16} />配置模型</button>{/if}
          </div>
        {/if}
        {#each entries as entry (entry.key)}
          {#if entry.kind === 'receipt'}
            <div class="assistant-receipt" class:failed={!entry.receipt.ok}><Icon name={entry.receipt.ok ? 'check' : 'info'} size={17} /><div><strong>{entry.receipt.operation.title}</strong><p>{entry.receipt.message}</p></div></div>
          {:else if entry.kind === 'notice'}
            <p class="assistant-notice">{entry.text}</p>
          {:else}
            <article class="assistant-message" class:user-message={entry.kind === 'user'}>
              <Icon name={entry.kind === 'user' ? 'user' : 'agent'} size={19} /><div><strong>{entry.kind === 'user' ? '你' : '追新助手'}</strong><p>{entry.text}</p></div>
            </article>
          {/if}
        {/each}
        {#if running}<div class="assistant-working" role="status"><Icon name="loader" class="spinning" size={16} />{stopping ? '正在停止…' : '助手正在处理…'}</div>{/if}
      </div>
      {#if !nearEnd && entries.length}<button type="button" class="button latest" onclick={() => void latest(true)}><Icon name="arrowDown" size={15} />最新消息</button>{/if}
    </div>
    {#if permissionsOpen}
      <aside class="permission-panel" id="assistant-permissions" aria-label="执行权限">
        <div class="permission-head"><h2>执行权限</h2><button type="button" class="text-button" onclick={() => void closePermissions()} aria-label="收起权限设置"><Icon name="close" size={16} /></button></div>
        <div class="permission-options" role="group" aria-label="权限级别">
          {#each modes as item (item.id)}
            <button type="button" class="button mode-key" aria-pressed={permission === item.id} disabled={!usable || running || stopping || saving} onclick={() => void change(item.id)}>
              <span><strong>{item.label}</strong><small>{item.detail}</small></span>{#if permission === item.id}<Icon name="check" size={16} />{/if}
            </button>
          {/each}
        </div>
        {#if unlock}
          <div class="permission-warning" role="status"><strong>允许自动执行？</strong><p>当前模型可直接订阅仓库、标记已读、检查更新和下载附件。缺少目标或参数时才会提问。</p><div><button type="button" class="text-button" bind:this={unlockButton} disabled={saving} onclick={() => { unlock = false; }}>取消</button><button type="button" class="button danger" disabled={saving} onclick={() => void change('full', true)}>启用完全权限</button></div></div>
        {/if}
        {#if permission === 'full'}
          <div class="diagnostics-grant">
            <div><strong>自动本机诊断</strong><Toggle checked={diagnostics} label="自动本机诊断" disabled={!usable || running || stopping || saving} onchange={() => void changeDiagnostics()} /></div>
            <p>允许查询 Windows、PowerShell 版本和系统盘空间。这些结果会发给当前模型，不逐项确认。</p>
          </div>
        {/if}
        <p class="permission-foot">权限保存在这台电脑，更换模型连接后需重新授权。</p>
      </aside>
    {/if}
  </div>

  <div class="assistant-bottom" hidden={localOpen}>
    {#if configError}<div class="assistant-error" role="alert"><Icon name="alert" size={17} /><span>{configError}</span><button type="button" class="text-button" onclick={() => void load()}>重试</button></div>{/if}
    {#if error}<p class="assistant-error" role="alert"><Icon name="alert" size={17} />{error}</p>{/if}
    {#if pending}
      <section class="pending-operation" aria-label="确认待执行操作"><Icon name="shieldCheck" size={20} /><div><p>等待确认</p><h2>{pending.operation.title}</h2><p>{pending.operation.detail}</p></div>
        <div class="pending-actions"><button type="button" class="button" disabled={stopping || saving} onclick={() => resolve(false)}>拒绝</button><button type="button" class="button primary" disabled={stopping || saving} onclick={() => resolve(true)}><Icon name="check" size={16} />确认执行</button></div>
      </section>
    {:else}
      <form class="assistant-compose" onsubmit={send}>
        <label for="ask-releasehub" class="visually-hidden">给助手发消息</label>
        <textarea id="ask-releasehub" rows="2" bind:this={composer} bind:value={draft} maxlength="2500" spellcheck="false" onkeydown={enter} placeholder="例如：查一下 Kazumi 当前版本…" disabled={!usable || stopping}></textarea>
        {#if running}<button type="button" class="button" onclick={() => void halt()} disabled={stopping}><Icon name="cancel" size={16} />{stopping ? '正在停止' : '停止'}</button>
        {:else}<button type="submit" class="button primary" disabled={!usable || !draft.trim() || stopping || saving}><Icon name="arrowUp" size={16} />发送</button>{/if}
      </form>
    {/if}
    <p class="assistant-meta">{preview ? '界面预览 · 不会连接模型或执行操作' : '消息和查询到的版本资料会发送给你选用的模型。'}{#if !pending}<span>Enter 发送 · Shift+Enter 换行</span>{/if}</p>
  </div>
</section>

<style>
  .assistant-workspace{container-type:inline-size;display:grid;grid-template-rows:auto auto minmax(115px,1fr) auto;gap:16px;min-height:100%;height:100%;min-width:0;color:var(--text);font-variant-numeric:tabular-nums}
  .assistant-heading,.assistant-toolbar,.assistant-toolbar-actions,.model-status,.assistant-meta,.assistant-compose{display:flex;align-items:center;gap:12px;min-width:0}
  .assistant-heading,.assistant-toolbar,.assistant-meta{justify-content:space-between}
  .assistant-heading h1{font-size:26px;line-height:1.3;font-weight:700;margin:0;color:var(--heading)}
  .assistant-heading p,.assistant-meta,.model-status,.assistant-notice,.assistant-working{font-size:13px;color:var(--muted);line-height:1.55}
  .assistant-heading p{margin-top:4px}.assistant-reset{flex:none}
  .assistant-toolbar{min-height:46px;border-bottom:1px solid var(--hairline);padding:0 1px 10px}
  .assistant-workspace.local-open{grid-template-rows:auto auto minmax(150px,1fr)}
  .local-work{min-width:0;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable}
  .assistant-workspace [hidden]{display:none}
  .assistant-toolbar-actions{flex-shrink:0;gap:14px}.model-status span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .model-status i{display:block;border-radius:50%;width:8px;height:8px;background:var(--muted);flex:none}.model-status i.ready{background:var(--cobalt)}
  .permission-toggle[aria-expanded='true'] :global(svg:last-child){transform:rotate(180deg)}
  .permission-toggle :global(svg:last-child){transition:transform 200ms var(--spring)}
  .assistant-body,.thread-shell{min-height:0;min-width:0;position:relative}
  .assistant-body{display:grid;grid-template-columns:minmax(0,1fr);gap:20px}.assistant-body.with-permissions{grid-template-columns:minmax(0,1fr) 248px}
  .thread{height:100%;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;padding:4px 13px 16px 2px;scrollbar-color:var(--neu-dark) transparent}
  .assistant-intro{margin:clamp(12px,5vh,56px) 0 20px 5px;max-width:760px}
  .assistant-intro> :global(svg){color:var(--subtle);margin-bottom:14px}.assistant-intro h2{font-size:22px;color:var(--heading);line-height:1.35;margin:0 0 7px}
  .assistant-intro p{font-size:14px;color:var(--muted);line-height:1.65;margin-bottom:20px}
  .assistant-prompts{display:flex;flex-wrap:wrap;gap:12px 14px}.assistant-prompts .button{min-height:42px;gap:8px}.assistant-prompts .button :global(svg:last-child){color:var(--muted)}
  .assistant-message,.assistant-receipt{display:grid;grid-template-columns:20px minmax(0,1fr);gap:12px;padding:13px 0;border-bottom:1px solid var(--hairline)}
  .assistant-message{margin-bottom:7px}.assistant-message :global(svg),.assistant-receipt :global(svg){margin-top:2px;color:var(--subtle)}
  .assistant-message strong,.assistant-receipt strong{font-size:13px;color:var(--heading)}
  .assistant-message p{white-space:pre-wrap;overflow-wrap:anywhere;max-width:72ch;color:var(--text);font-size:14px;line-height:1.7;margin:5px 0 0}
  .assistant-receipt{padding-block:9px;margin-inline-start:32px}.assistant-receipt :global(svg){color:var(--cobalt)}.assistant-receipt.failed :global(svg){color:var(--danger)}
  .assistant-receipt p,.assistant-notice,.assistant-working{font-size:13px;color:var(--muted);line-height:1.6;overflow-wrap:anywhere}.assistant-receipt p{margin:3px 0 0}
  .assistant-notice,.assistant-working{margin:12px 0}.assistant-working,.assistant-error{display:flex;align-items:center;gap:9px}
  .latest{position:absolute;right:16px;bottom:8px}.assistant-bottom{border-top:1px solid var(--hairline);padding-top:14px;min-width:0}
  .assistant-compose{align-items:end;gap:15px}.assistant-compose textarea{min-width:0;width:100%;padding:12px 14px;min-height:64px;max-height:135px;resize:vertical;line-height:1.55;font-size:14px;border-radius:var(--r-key);caret-color:var(--cobalt)}
  .assistant-compose textarea::placeholder{color:var(--muted);opacity:1}.assistant-compose .button{min-height:42px;flex:none}
  .assistant-meta{gap:8px;flex-wrap:wrap;margin-top:11px;font-size:12px}.assistant-meta span{white-space:nowrap}
  .assistant-error{font-size:13px;color:var(--danger);margin:0 0 10px;overflow-wrap:anywhere}.assistant-error :global(svg){flex:none}
  .pending-operation{display:grid;grid-template-columns:20px minmax(0,1fr) auto;align-items:start;gap:12px;min-width:0;padding:3px 2px 4px;animation:ready 190ms var(--spring-soft)}
  .pending-operation> :global(svg){color:var(--cobalt);margin-top:3px}.pending-operation h2{font-size:17px;margin:3px 0;overflow-wrap:anywhere}
  .pending-operation p{font-size:13px;line-height:1.6;color:var(--muted);overflow-wrap:anywhere}.pending-actions{display:flex;gap:10px;align-self:center}
  .permission-panel{min-height:0;overflow:auto;border-inline-start:1px solid var(--hairline);padding:4px 11px 14px 16px;scrollbar-color:var(--neu-dark) transparent}
  .permission-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:13px}.permission-head h2{font-size:16px;color:var(--heading)}
  .permission-options{display:grid;gap:11px;min-width:0}.permission-options .mode-key{min-height:55px;display:flex;justify-content:space-between;gap:8px;text-align:start;white-space:normal;padding:9px 12px}
  .mode-key span{display:grid;gap:3px}.mode-key small,.permission-foot,.permission-warning p{font-size:12px;line-height:1.55;color:var(--muted)}
  .diagnostics-grant{border-top:1px solid var(--hairline);margin-top:14px;padding-top:10px}
  .diagnostics-grant>div{display:flex;align-items:center;justify-content:space-between;gap:8px}
  .diagnostics-grant strong{font-size:13px;color:var(--heading)}
  .diagnostics-grant p{font-size:12px;line-height:1.55;color:var(--muted);margin:6px 0 0}
  .permission-foot{margin:14px 0 0}.permission-warning{border-block-start:1px solid var(--hairline);padding:11px 0 0;margin-top:14px;color:var(--danger);font-size:13px}
  .permission-warning p{margin:4px 0 11px}.permission-warning>div{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
  .visually-hidden{position:absolute;width:1px;height:1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  @keyframes ready{from{transform:translateY(5px)}to{transform:translateY(0)}}
  @container (max-width:570px){.assistant-body.with-permissions{grid-template-columns:minmax(0,1fr) 195px;gap:8px}.permission-panel{padding-inline-start:9px}.pending-operation{grid-template-columns:20px minmax(0,1fr)}.pending-actions{grid-column:2;flex-wrap:wrap}}
  @container (max-width:450px){.assistant-toolbar,.assistant-toolbar-actions{flex-wrap:wrap}.assistant-toolbar-actions{flex-shrink:1}.assistant-body.with-permissions{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(90px,1fr) minmax(120px,1fr)}.permission-panel{border-inline-start:0;border-top:1px solid var(--hairline)}}
  @media (prefers-reduced-motion:reduce){.pending-operation{animation:none}.permission-toggle :global(svg:last-child){transition:none}}
  @media (forced-colors:active){.assistant-workspace button{border:1px solid ButtonText}.assistant-compose textarea{border:1px solid CanvasText}.model-status i{background:CanvasText}}
</style>
