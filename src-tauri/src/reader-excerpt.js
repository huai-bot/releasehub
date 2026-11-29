// Fixed, read-only script. Never pass model output into the remote webview.
(() => {
  if (location.origin !== 'https://github.com') return null;
  const ignored = 'header, footer, nav, .AppHeader, .pagehead, .Layout-sidebar, .file-navigation, aside, form, input, textarea, select, button, script, style, svg, pre, code, [hidden], [aria-hidden="true"], [contenteditable]';
  const scope = document.querySelector('#repo-content-turbo-frame') || document.querySelector('[role="main"]') || document.querySelector('main') || document.body;
  if (!scope) return null;
  const markdownBodies = Array.from(scope.querySelectorAll('.markdown-body')).filter(el => !el.closest(ignored) && !el.parentElement?.closest('.markdown-body'));
  const roots = markdownBodies.length > 0 ? markdownBodies : [scope];
  const parts = [];
  let size = 0;
  const limit = 48000;
  let previous = null;
  outer: for (const root of roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === 1) return node.matches(ignored) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        return node.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
    });
    let node;
    while ((node = walker.nextNode())) {
      if (!node.parentElement.checkVisibility?.() && !node.parentElement.getClientRects().length) continue;
      const block = node.parentElement.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote,td,th,tr,div,section,article');
      const text = (size ? (previous === block ? ' ' : '\n\n') : '') + node.textContent.trim();
      parts.push(text.slice(0, limit - size));
      size += text.length;
      previous = block;
      if (size >= limit) break outer;
    }
    previous = null;
  }
  return { text: parts.join(''), truncated: size >= limit };
})()
