import { Invoice, ShopSettings } from '../services/api';

export type ReceiptWidthMm = 58 | 80;

const ESC = 0x1b;
const GS = 0x1d;

function encodeAscii(text: string): number[] {
  // Replace common Unicode symbols (like ₹) with ASCII-safe thermal equivalents
  const normalized = text
    .replace(/₹/g, 'Rs.')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/–|—/g, '-')
    .replace(/[^\x20-\x7E\n]/g, ' ');
  const out: number[] = [];
  for (let i = 0; i < normalized.length; i++) {
    out.push(normalized.charCodeAt(i) & 0x7f);
  }
  return out;
}

class EscPosBuilder {
  private buf: number[] = [];
  private readonly cols: number;

  constructor(widthMm: ReceiptWidthMm = 58) {
    this.cols = widthMm === 80 ? 48 : 32;
    this.buf.push(ESC, 0x40); // ESC @ Initialize printer
  }

  align(mode: 'left' | 'center' | 'right'): this {
    const n = mode === 'center' ? 1 : mode === 'right' ? 2 : 0;
    this.buf.push(ESC, 0x61, n);
    return this;
  }

  bold(on: boolean): this {
    this.buf.push(ESC, 0x45, on ? 1 : 0);
    return this;
  }

  doubleSize(on: boolean): this {
    this.buf.push(GS, 0x21, on ? 0x11 : 0x00);
    return this;
  }

  line(text = ''): this {
    const wrapped = wrapText(text, this.cols);
    for (const l of wrapped) {
      this.buf.push(...encodeAscii(l), 0x0a);
    }
    return this;
  }

  rawLine(text: string): this {
    this.buf.push(...encodeAscii(text), 0x0a);
    return this;
  }

  rule(char = '-'): this {
    return this.rawLine(char.repeat(this.cols));
  }

  twoCol(left: string, right: string): this {
    const r = right.trim();
    const maxLeft = Math.max(4, this.cols - r.length - 1);
    const l = left.trim().slice(0, maxLeft);
    const spaces = Math.max(1, this.cols - l.length - r.length);
    return this.rawLine(`${l}${' '.repeat(spaces)}${r}`);
  }

  feed(lines = 3): this {
    this.buf.push(ESC, 0x64, Math.max(1, Math.min(10, lines)));
    return this;
  }

  cut(): this {
    this.buf.push(GS, 0x56, 0x42, 0x00); // GS V B 0 (partial cut with feed)
    return this;
  }

  toUint8Array(): Uint8Array {
    return new Uint8Array(this.buf);
  }
}

export function wrapText(text: string, maxCols: number): string[] {
  const clean = (text || '').replace(/\r/g, '');
  if (!clean) return [''];
  const lines: string[] = [];
  for (const paragraph of clean.split('\n')) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      if (word.length > maxCols) {
        if (current) {
          lines.push(current);
          current = '';
        }
        for (let i = 0; i < word.length; i += maxCols) {
          lines.push(word.slice(i, i + maxCols));
        }
      } else if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= maxCols) {
        current += ' ' + word;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fmtMoney(n: number): string {
  return `Rs.${(Number(n) || 0).toFixed(2)}`;
}

function fmtDateTime(iso: string): string {
  try {
    const d = new Date(iso);
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
  } catch {
    return iso;
  }
}

export function buildTestReceiptBytes(
  settings: ShopSettings,
  widthMm: ReceiptWidthMm = 58
): Uint8Array {
  const b = new EscPosBuilder(widthMm);
  b.align('center')
    .bold(true)
    .line(settings.shop_name || 'Shop Billing')
    .bold(false)
    .line(settings.address || '')
    .rule('=')
    .bold(true)
    .line('PRINTER TEST RECEIPT')
    .bold(false)
    .line(`Width: ${widthMm}mm (${widthMm === 80 ? 48 : 32} cols)`)
    .line(`Date: ${fmtDateTime(new Date().toISOString())}`)
    .rule('-')
    .align('left')
    .twoCol('Test Item x 2', fmtMoney(200))
    .twoCol('CGST (9%)', fmtMoney(18))
    .twoCol('SGST (9%)', fmtMoney(18))
    .rule('=')
    .bold(true)
    .twoCol('GRAND TOTAL', fmtMoney(236))
    .bold(false)
    .rule('-')
    .align('center')
    .line('Bluetooth Thermal Printer Ready!')
    .feed(3)
    .cut();
  return b.toUint8Array();
}

export function buildInvoiceReceiptBytes(
  invoice: Invoice,
  settings: ShopSettings,
  widthMm: ReceiptWidthMm = 58
): Uint8Array {
  const b = new EscPosBuilder(widthMm);

  // Header
  b.align('center')
    .bold(true)
    .line(settings.shop_name || 'Shop Billing')
    .bold(false);
  if (settings.address) b.line(settings.address);
  if (settings.contact_no) b.line(`Ph: ${settings.contact_no}`);
  if (settings.gstin) b.bold(true).line(`GSTIN: ${settings.gstin}`).bold(false);

  b.rule('=')
    .bold(true)
    .line(invoice.is_gst_bill ? 'TAX INVOICE' : 'BILL OF SUPPLY')
    .bold(false)
    .align('left')
    .twoCol(`No: ${invoice.invoice_number}`, fmtDateTime(invoice.invoice_date));

  if (invoice.customer_name) b.line(`Cust: ${invoice.customer_name}`);
  if (invoice.customer_phone) b.line(`Ph: ${invoice.customer_phone}`);
  if (invoice.customer_gstin) b.line(`Cust GSTIN: ${invoice.customer_gstin}`);

  b.rule('-');
  b.bold(true).twoCol('Item / Qty x Rate', 'Amount').bold(false);
  b.rule('-');

  // Items
  for (const item of invoice.items || []) {
    b.bold(true).line(item.product_name).bold(false);
    const qtyRate = `${item.quantity} ${item.unit} x ${item.unit_price.toFixed(2)}${
      item.gst_rate > 0 ? ` (${item.gst_rate}%)` : ''
    }`;
    const lineGross = item.quantity * item.unit_price;
    b.twoCol(qtyRate, lineGross.toFixed(2));
  }

  b.rule('-');

  // Totals
  if ((invoice.discount_amount || 0) > 0) {
    const gross = (invoice.subtotal || 0) + (invoice.discount_amount || 0);
    b.twoCol('Gross Total', fmtMoney(gross));
    b.twoCol('Discount', `-${fmtMoney(invoice.discount_amount || 0)}`);
  }

  b.twoCol('Taxable Value', fmtMoney(invoice.subtotal || 0));

  if ((invoice.transport_charges || 0) > 0) {
    b.twoCol('Transport', fmtMoney(invoice.transport_charges));
  }

  if (invoice.is_gst_bill) {
    if ((invoice.igst_amount || 0) > 0) {
      b.twoCol('IGST', fmtMoney(invoice.igst_amount));
    } else {
      if ((invoice.cgst_amount || 0) > 0) b.twoCol('CGST', fmtMoney(invoice.cgst_amount));
      if ((invoice.sgst_amount || 0) > 0) b.twoCol('SGST', fmtMoney(invoice.sgst_amount));
    }
  }

  const rawTotal =
    Math.round(((invoice.subtotal || 0) + (invoice.transport_charges || 0) + (invoice.total_tax || 0)) * 100) / 100;
  const roundOffDiff = Math.round(((invoice.total_amount || 0) - rawTotal) * 100) / 100;
  if (Math.abs(roundOffDiff) >= 0.01) {
    const sign = roundOffDiff > 0 ? '+' : '-';
    b.twoCol('Round Off', `${sign}${fmtMoney(Math.abs(roundOffDiff))}`);
  }

  b.rule('=')
    .bold(true)
    .twoCol('GRAND TOTAL', fmtMoney(invoice.total_amount))
    .bold(false)
    .twoCol('Payment Mode', invoice.payment_mode || 'Cash')
    .rule('-');

  if (invoice.terms_and_conditions) {
    b.align('left').line(invoice.terms_and_conditions);
  }

  b.align('center')
    .line('Thank you for your business!')
    .feed(4)
    .cut();

  return b.toUint8Array();
}
