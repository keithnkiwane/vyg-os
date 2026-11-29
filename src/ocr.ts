// Phone-only form reading with Tesseract.js. Nothing leaves the phone except the
// one-time download of the OCR engine and English language data.
import { createWorker } from 'tesseract.js';

const LABELS: Array<[string, RegExp]> = [
  ['guardianPhone', /(parent|guardian)['’s]*\s*(tel|phone|contact|cell|mobile|number|no)[^:]*[:\-]?\s*(.+)/i],
  ['guardianName', /(parent|guardian)['’s]*\s*(\/\s*guardian\s*)?(full\s*)?(name)?\s*[:\-]\s*(.+)/i],
  ['fullName', /^(member['’s]*\s*)?(full\s*)?name\s*(of\s*member)?\s*[:\-]\s*(.+)/i],
  ['phone', /^(member['’s]*\s*)?(tel|phone|contact|cell|mobile|whatsapp)[^:]*[:\-]\s*(.+)/i],
  ['dob', /(date\s*of\s*birth|d\.?\s*o\.?\s*b\.?|birth\s*date)\s*[:\-]?\s*(.+)/i],
  ['age', /^age\s*[:\-]\s*(.+)/i],
  ['gender', /^(gender|sex)\s*[:\-]\s*(.+)/i],
  ['address', /^(address|residence|community|location|area)[^:]*[:\-]\s*(.+)/i],
  ['joinDate', /(date\s*joined|joining\s*date|date)\s*[:\-]\s*(.+)/i],
];

function lastGroup(m: RegExpExecArray): string {
  for (let i = m.length - 1; i > 0; i--) if (m[i] && m[i]!.trim()) return m[i]!.trim();
  return '';
}

function toISO(raw: string): string {
  const s = raw.trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return m[1] + '-' + m[2]!.padStart(2, '0') + '-' + m[3]!.padStart(2, '0');
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/.exec(s);
  if (m) return m[3] + '-' + m[2]!.padStart(2, '0') + '-' + m[1]!.padStart(2, '0'); // day/month/year
  return '';
}

export function parseFormText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/).map((l) => l.replace(/[_|]{2,}/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (const line of lines) {
    for (const [field, re] of LABELS) {
      if (out[field]) continue;
      const m = re.exec(line);
      if (m) {
        const v = lastGroup(m).replace(/^[:\-\s]+/, '');
        if (v && v.length > 1) {
          out[field] = v.slice(0, 200);
          break;
        }
      }
    }
  }
  if (out.dob) {
    const iso = toISO(out.dob);
    if (iso) out.dob = iso;
  }
  if (out.joinDate) out.joinDate = toISO(out.joinDate);
  if (out.gender) out.gender = /^m/i.test(out.gender) ? 'Male' : /^f/i.test(out.gender) ? 'Female' : '';
  out.notes = 'Read on the phone. Text found on the form:\n' + lines.slice(0, 40).join('\n');
  return out;
}

export async function readOnPhone(blobs: Blob[]): Promise<Record<string, string>> {
  const worker = await createWorker('eng');
  try {
    let text = '';
    for (const b of blobs) {
      const r = await worker.recognize(b);
      text += r.data.text + '\n';
    }
    return parseFormText(text);
  } finally {
    await worker.terminate();
  }
}
