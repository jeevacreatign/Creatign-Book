// Text boxes grow with what is typed or loaded into them, so a long line description, note or
// subject is shown in full instead of being cut off inside a one- or two-line box. A box never
// shrinks below the rows it was given, and stops growing at 480px, where it scrolls.
// Opt out with data-fixed-height on a textarea.
const MAX = 480;

function fit(t: HTMLTextAreaElement) {
  if (t.dataset.fixedHeight !== undefined || !t.isConnected) return;
  t.style.height = 'auto';
  const h = Math.min(t.scrollHeight + 2, MAX);
  t.style.height = `${h}px`;
  t.style.overflowY = t.scrollHeight + 2 > MAX ? 'auto' : 'hidden';
}

const fitAll = (root: ParentNode = document) => root.querySelectorAll('textarea').forEach((t) => fit(t as HTMLTextAreaElement));

export function installTextareaAutogrow() {
  document.addEventListener('input', (e) => e.target instanceof HTMLTextAreaElement && fit(e.target), true);
  // Values set by the app (loading a saved invoice, picking an item) do not fire input events.
  const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  if (desc?.set && desc.get) {
    Object.defineProperty(HTMLTextAreaElement.prototype, 'value', {
      configurable: true,
      get: desc.get,
      set(v: string) {
        desc.set!.call(this, v);
        const t = this as HTMLTextAreaElement;
        requestAnimationFrame(() => fit(t));
      },
    });
  }
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      fitAll();
    });
  }).observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', () => fitAll());
}
