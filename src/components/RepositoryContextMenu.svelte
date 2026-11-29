<script lang="ts">
  import { tick } from 'svelte';
  import { repositoryLink } from '../lib/ui';
  import Icon from './Icon.svelte';

  let { scope, blocked, oncopy }: { scope: string; blocked: boolean; oncopy: (url: string) => void } = $props();
  type Menu = { url: string; returnTo: HTMLElement | null; scope: string; x: number; y: number };
  let menu = $state.raw<Menu | null>(null);
  let panel: HTMLDivElement | undefined = $state();
  const focusable = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]';

  function dismiss(restoreFocus = false) {
    const anchor = restoreFocus ? menu?.returnTo : null;
    menu = null;
    if (anchor?.isConnected) anchor.focus({ preventScroll: true });
  }
  $effect(() => {
    if (menu && (blocked || menu.scope !== scope)) dismiss();
  });

  function open(target: EventTarget | null, point?: { x: number; y: number }) {
    const element = target instanceof Element ? target : null;
    const owner = element?.closest<HTMLElement>('[data-repository]');
    if (blocked || !owner || owner.closest('[hidden]') || document.querySelector('dialog[open]')) return false;
    const url = repositoryLink(owner.dataset.repository ?? '');
    if (!url) return false;

    const control = element?.closest<HTMLElement>(focusable);
    const returnTo = control && owner.contains(control) ? control : owner.querySelector<HTMLElement>(focusable);
    const bounds = (returnTo ?? owner).getBoundingClientRect();
    const next = { url, returnTo, scope, x: point?.x ?? bounds.left, y: point?.y ?? bounds.bottom + 4 };
    menu = next;
    void tick().then(() => {
      if (menu !== next || !panel) return;
      const { width, height } = panel.getBoundingClientRect();
      menu = {
        ...next,
        x: Math.max(8, Math.min(next.x, window.innerWidth - width - 8)),
        y: Math.max(8, Math.min(next.y, window.innerHeight - height - 8)),
      };
      panel.querySelector('button')?.focus({ preventScroll: true });
    });
    return true;
  }

  function context(event: MouseEvent) {
    event.preventDefault();
    if (event.target instanceof Node && panel?.contains(event.target)) return;
    dismiss();
    const point = event.button === 2 || event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined;
    open(event.target, point);
  }
  function keys(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (menu && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    } else if (menu && event.key === 'Tab') {
      dismiss(true);
    } else if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && !event.repeat) {
      // WebView2 native menus are disabled; handle the keyboard gesture ourselves.
      if (event.target instanceof Node && panel?.contains(event.target)) { event.preventDefault(); return; }
      if (open(event.target)) event.preventDefault();
    }
  }
  function copyLink() {
    const url = menu?.url;
    dismiss(true);
    if (url) oncopy(url);
  }
</script>

<svelte:window oncontextmenucapture={context} onkeydowncapture={keys}
  onpointerdowncapture={(event) => { if (event.target instanceof Node && !panel?.contains(event.target)) dismiss(); }}
  onblur={() => dismiss()} onresize={() => dismiss(true)} />
<svelte:document onscrollcapture={(event) => { if (event.target instanceof Node && !panel?.contains(event.target)) dismiss(true); }} />

{#if menu}
  <div class="repository-menu" role="menu" aria-label="仓库操作" bind:this={panel} style:left={`${menu.x}px`} style:top={`${menu.y}px`}>
    <button type="button" role="menuitem" tabindex="-1" onclick={copyLink}><Icon name="copy" size={16} />复制仓库链接</button>
  </div>
{/if}

<style>
  .repository-menu { position: fixed; z-index: 82; width: max-content; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px); overflow: auto; padding: 6px; border: 1px solid var(--hairline, var(--border)); border-radius: 12px; background: var(--glass-panel, var(--surface)); backdrop-filter: var(--glass-filter, none); box-shadow: var(--raise, 0 12px 32px #0f172a24); }
  .repository-menu button { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 34px; padding: 6px 10px; border-radius: 6px; color: var(--text); text-align: left; font-size: 13px; }
  .repository-menu button:hover, .repository-menu button:focus-visible { background: var(--accent-soft); color: var(--accent); outline-offset: -2px; }
</style>
