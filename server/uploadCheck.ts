// What the app accepts as an uploaded file (attachments, Document Vault, receipts).
//
// A file is kept only when its extension is on the list AND its first bytes match that format, so a
// renamed file (an .exe or an HTML page saved as .pdf) is turned away. HTML, SVG and programs are
// never accepted. Files that pass are still served with a sandbox policy (see uploadHeaders in app.ts).
import fs from 'node:fs';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { HttpError } from './http';

export const MAX_FILES = 10;
export const MAX_FILE_MB = 10;

type Kind = { mime: string; sig: (b: Buffer) => boolean };
const starts = (b: Buffer, ...bytes: number[]) => bytes.every((x, i) => b[i] === x);
const ascii = (b: Buffer, s: string, at = 0) => b.subarray(at, at + s.length).toString('latin1') === s;
const OLE = (b: Buffer) => starts(b, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1); // .xls, .doc
const ZIP = (b: Buffer) => starts(b, 0x50, 0x4b, 0x03, 0x04); // .xlsx, .docx, .ods, .odt
/** Plain text (CSV and friends): no NUL bytes and no markup a browser would run. */
const TEXT = (b: Buffer) => !b.includes(0) && !/<\s*(script|html|svg|!doctype|iframe|object|embed)\b/i.test(b.toString('utf8'));

export const ALLOWED: Record<string, Kind> = {
  pdf: { mime: 'application/pdf', sig: (b) => ascii(b, '%PDF-') },
  png: { mime: 'image/png', sig: (b) => starts(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) },
  jpg: { mime: 'image/jpeg', sig: (b) => starts(b, 0xff, 0xd8, 0xff) },
  jpeg: { mime: 'image/jpeg', sig: (b) => starts(b, 0xff, 0xd8, 0xff) },
  gif: { mime: 'image/gif', sig: (b) => ascii(b, 'GIF87a') || ascii(b, 'GIF89a') },
  bmp: { mime: 'image/bmp', sig: (b) => ascii(b, 'BM') },
  webp: { mime: 'image/webp', sig: (b) => ascii(b, 'RIFF') && ascii(b, 'WEBP', 8) },
  xls: { mime: 'application/vnd.ms-excel', sig: (b) => OLE(b) || (TEXT(b) && /^\s*<\?xml[\s\S]*urn:schemas-microsoft-com:office:spreadsheet/.test(b.toString('utf8'))) },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', sig: ZIP },
  doc: { mime: 'application/msword', sig: OLE },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sig: ZIP },
  ods: { mime: 'application/vnd.oasis.opendocument.spreadsheet', sig: ZIP },
  odt: { mime: 'application/vnd.oasis.opendocument.text', sig: ZIP },
  csv: { mime: 'text/csv', sig: TEXT },
  tsv: { mime: 'text/tab-separated-values', sig: TEXT },
  txt: { mime: 'text/plain', sig: TEXT },
};
export const ALLOWED_LABEL = 'PDF, PNG, JPG, GIF, BMP, WEBP, XLS, XLSX, CSV, TSV, TXT, DOC, DOCX, ODS or ODT';

/** The problem with one stored upload, or undefined when it may be kept (and the MIME type to keep). */
export function checkUpload(file: { originalname: string; size: number; path: string }): { error?: string; mime?: string } {
  const name = file.originalname;
  if (!file.size) return { error: `${name} is empty (0 bytes)` };
  const ext = (name.match(/\.([A-Za-z0-9]+)$/)?.[1] || '').toLowerCase();
  const kind = ALLOWED[ext];
  if (!kind) return { error: `${name}: this file type is not allowed. Upload ${ALLOWED_LABEL} files.` };
  const fd = fs.openSync(file.path, 'r');
  const head = Buffer.alloc(4096);
  const n = fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  if (!kind.sig(head.subarray(0, n))) return { error: `${name}: the contents do not match a .${ext} file` };
  return { mime: kind.mime };
}

const removeAll = (files: Express.Multer.File[]) => {
  for (const f of files) {
    try {
      if (f.path) fs.rmSync(f.path, { force: true });
    } catch {
      /* already gone */
    }
  }
};

/**
 * Wrap multer's array() handler: clear 400 errors for too many or too large files, then reject the
 * whole upload (and delete what was written) if any file is empty, of a type we do not take, or
 * not what its extension says.
 */
export function checkedUpload(multerArray: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    multerArray(req, res, (err?: unknown) => {
      const files = (req.files as Express.Multer.File[]) || [];
      if (err) {
        removeAll(files);
        const code = (err as { code?: string }).code;
        if (code === 'LIMIT_FILE_COUNT' || code === 'LIMIT_UNEXPECTED_FILE') return next(new HttpError(400, `You can upload at most ${MAX_FILES} files at a time`));
        if (code === 'LIMIT_FILE_SIZE') return next(new HttpError(400, `Each file must be ${MAX_FILE_MB}MB or smaller`));
        return next(err);
      }
      for (const f of files) {
        const r = checkUpload(f);
        if (r.error) {
          removeAll(files);
          return next(new HttpError(400, r.error));
        }
        f.mimetype = r.mime!;
      }
      next();
    });
  };
}
