// PDF/Print for the /print/... pages, without leaving the current page or opening a new tab.
//
// printPage(url): opens the browser's print dialog. Desktop browsers print a hidden iframe;
//   iPhone / iPad Safari prints the outer page instead of an iframe, so there the print page opens
//   in the same tab, prints itself and goes back when the dialog closes (?back=1).
// printPage(url, { pdf: true }): downloads a PDF file straight away, named after the document
//   (INV-0024.pdf). The hidden iframe draws the page into a PDF and hands the file back here.
import { downloadBlob } from './pdf';

const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function withParams(url: string, params: Record<string, string>) {
  const u = new URL(url, window.location.origin);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.pathname + u.search;
}

type PdfMessage = { type: 'creatign-pdf'; ok: true; blob: Blob; fileName: string } | { type: 'creatign-pdf'; ok: false; error: string };

let listening = false;
let onPdfError: ((msg: string) => void) | undefined;

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener('message', (e: MessageEvent<PdfMessage>) => {
    if (e.origin !== window.location.origin || e.data?.type !== 'creatign-pdf') return;
    document.getElementById('print-frame')?.remove();
    if (e.data.ok) downloadBlob(e.data.blob, e.data.fileName);
    else onPdfError?.(e.data.error);
  });
}

export function printPage(url: string, opts: { pdf?: boolean; onError?: (msg: string) => void } = {}) {
  if (!opts.pdf && isIOS()) {
    window.location.assign(withParams(url, { auto: '1', back: '1' }));
    return;
  }
  listen();
  onPdfError = opts.onError;
  // The print page lends its name (INV-0024) to this tab's title so the dialog suggests it as the
  // file name; put the title back once the person returns from the dialog.
  const title = document.title;
  const restore = () => {
    document.title = title;
    window.removeEventListener('focus', restore);
  };
  setTimeout(() => window.addEventListener('focus', restore), 1500);
  setTimeout(restore, 2 * 60 * 1000);
  document.getElementById('print-frame')?.remove();
  const frame = document.createElement('iframe');
  frame.id = 'print-frame';
  frame.setAttribute('aria-hidden', 'true');
  // A real width so the page lays out as it prints; kept off screen.
  frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:900px;height:1200px;border:0;visibility:hidden';
  frame.src = withParams(url, opts.pdf ? { pdf: '1', embed: '1' } : { auto: '1', embed: '1' });
  document.body.appendChild(frame);
  setTimeout(() => frame.remove(), 10 * 60 * 1000);
}
