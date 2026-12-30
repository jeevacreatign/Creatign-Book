// Opens the browser's print dialog (which also offers "Save as PDF") for one of the /print/... pages
// without leaving the current page or opening a new tab.
//
// Desktop browsers: the print page loads in a hidden iframe and prints itself (?auto=1).
// iPhone / iPad: Safari prints the outer page instead of an iframe, so the print page opens in the
// same tab, prints itself, and goes back to where the person was once the dialog closes (?back=1).

const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function withParams(url: string, params: Record<string, string>) {
  const u = new URL(url, window.location.origin);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.pathname + u.search;
}

export function printPage(url: string) {
  if (isIOS()) {
    window.location.assign(withParams(url, { auto: '1', back: '1' }));
    return;
  }
  document.getElementById('print-frame')?.remove();
  const frame = document.createElement('iframe');
  frame.id = 'print-frame';
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  frame.src = withParams(url, { auto: '1', embed: '1' });
  document.body.appendChild(frame);
  // Tidy up once printing is over; a later print replaces it anyway.
  setTimeout(() => frame.remove(), 10 * 60 * 1000);
}
