// Branded PDF: Ebadsave logo at the top, faint "Ebadsave" watermark in the middle, contact footer.
import { LOGO_JPEG_BASE64 } from './reportLogo';

export type ReportTable = {
  title: string;
  date: string;
  header: string[];
  widths: number[];
  rows: string[][];
  notes: string[];
  footer: string;
};

const ROWS_PER_PAGE = 18;

function safe(value: string, max: number): string {
  return value.normalize('NFKD').replace(/[^\x20-\x7E]/g, '?').slice(0, max).replace(/[\\()]/g, '\\$&');
}

const text = (x: number, y: number, size: number, value: string, max = 120) =>
  `BT /F1 ${size} Tf 0 g 1 0 0 1 ${x} ${y} Tm (${safe(value, max)}) Tj ET\n`;

export function buildReportPdf(table: ReportTable): Uint8Array {
  const pages: string[] = [];
  const count = Math.max(1, Math.ceil(table.rows.length / ROWS_PER_PAGE));

  for (let page = 0; page < count; page++) {
    let s = 'q 60 0 0 60 40 505 cm /Logo Do Q\n';
    s += text(112, 545, 16, table.title);
    s += text(112, 525, 10, `Date: ${table.date}    Page ${page + 1} of ${count}`);

    const line = (cells: string[], y: number, size: number) => {
      let x = 40;
      cells.forEach((cell, i) => {
        // About half the font size per character keeps text inside its column.
        s += text(x, y, size, cell, Math.floor(table.widths[i] / (size * 0.56)));
        x += table.widths[i];
      });
    };
    line(table.header, 478, 9);
    s += '0.09 0.4 0.2 RG 1 w 40 470 m 802 470 l S\n';
    table.rows.slice(page * ROWS_PER_PAGE, (page + 1) * ROWS_PER_PAGE)
      .forEach((row, i) => line(row, 452 - i * 19, 9));
    if (page === count - 1) table.notes.forEach((note, i) => { s += text(40, 90 - i * 13, 8, note, 180); });

    // Watermark last, see-through, so it stays on top of the figures without hiding them.
    s += 'q /Faint gs BT /F1 120 Tf 0.09 0.4 0.2 rg 1 0 0 1 154 250 Tm (Ebadsave) Tj ET Q\n';
    s += '0.09 0.4 0.2 RG 0.5 w 40 46 m 802 46 l S\n';
    s += text(40, 30, 10, table.footer, 160);
    pages.push(s);
  }

  const encoder = new TextEncoder();
  const logo = Uint8Array.from(atob(LOGO_JPEG_BASE64), (c) => c.charCodeAt(0));
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (id: number, ...parts: Array<string | Uint8Array>) => {
    offsets[id] = length;
    push(`${id} 0 obj\n`);
    parts.forEach(push);
    push('\nendobj\n');
  };

  // 1 catalog, 2 page list, 3 font, 4 logo, 5 transparency, then two per page.
  const pageIds = pages.map((_, i) => 6 + i * 2);
  push('%PDF-1.4\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  object(4, `<< /Type /XObject /Subtype /Image /Width 300 /Height 300 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${logo.length} >>\nstream\n`, logo, '\nendstream');
  object(5, '<< /Type /ExtGState /ca 0.12 >>');
  pages.forEach((stream, i) => {
    object(pageIds[i], `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 3 0 R >> /XObject << /Logo 4 0 R >> /ExtGState << /Faint 5 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`);
    object(pageIds[i] + 1, `<< /Length ${encoder.encode(stream).length} >>\nstream\n${stream}endstream`);
  });

  const xref = length;
  push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);

  const pdf = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { pdf.set(chunk, at); at += chunk.length; }
  return pdf;
}
