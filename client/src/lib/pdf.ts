// Turns a rendered page (an invoice, quote, receipt, statement or voucher) into an A4 PDF file.
// The page is drawn at twice screen resolution and cut into A4 pages from the top; the libraries
// load only when a PDF is made, so they add nothing to the app's first load.

export function pdfFileName(title: string) {
  const clean = title.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim();
  return `${clean || 'document'}.pdf`;
}

export async function elementToPdf(el: HTMLElement): Promise<Blob> {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import('html2canvas'), import('jspdf')]);
  await document.fonts?.ready;
  const canvas = await html2canvas(el, { scale: 2, useCORS: true, backgroundColor: '#ffffff', logging: false, windowWidth: el.scrollWidth });
  const pdf = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait', compress: true });
  const pageW = 210;
  const pageH = 297;
  const pxPerPage = Math.floor((canvas.width * pageH) / pageW);
  const slice = document.createElement('canvas');
  slice.width = canvas.width;
  for (let top = 0, page = 0; top < canvas.height; top += pxPerPage, page++) {
    const h = Math.min(pxPerPage, canvas.height - top);
    slice.height = h;
    const ctx = slice.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, slice.width, h);
    ctx.drawImage(canvas, 0, top, canvas.width, h, 0, 0, canvas.width, h);
    if (page > 0) pdf.addPage();
    pdf.addImage(slice.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, pageW, (h * pageW) / canvas.width);
  }
  return pdf.output('blob');
}

export function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
