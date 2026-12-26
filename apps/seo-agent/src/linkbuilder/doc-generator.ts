import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export type DocumentFormat = "pdf" | "doc" | "txt";

export type GenerateAttachmentInput = {
  dir: string;
  fileStem: string;
  format: DocumentFormat;
  title: string;
  body: string;
  url?: string | null;
};

function sanitizeAsciiLine(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, " ")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wrapWords(text: string, maxCols = 78): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxCols) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function escapePdfString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function buildPdfBuffer(title: string, body: string, url?: string | null): Buffer {
  const safeTitle = sanitizeAsciiLine(title) || "Reference Guide & Resource";
  const paragraphs = body
    .split(/\n+/)
    .map((p) => sanitizeAsciiLine(p))
    .filter(Boolean);
  const bodyLines: string[] = [];
  for (const p of paragraphs) {
    bodyLines.push(...wrapWords(p, 76));
    bodyLines.push("");
  }
  const safeUrl = url ? sanitizeAsciiLine(url) : "";
  if (safeUrl) {
    bodyLines.push(`Reference URL: ${safeUrl}`);
  }
  if (!bodyLines.length) {
    bodyLines.push("Practical guide and reference resource.");
  }

  const clipped = bodyLines.slice(0, 38);
  const ops: string[] = [
    "BT",
    "/F1 15 Tf",
    "54 744 Td",
    `(${escapePdfString(safeTitle.slice(0, 74))}) Tj`,
    "/F1 10 Tf",
    "0 -24 Td",
  ];
  for (const line of clipped) {
    if (!line) {
      ops.push("0 -12 Td");
    } else {
      ops.push(`(${escapePdfString(line)}) Tj`, "0 -15 Td");
    }
  }
  ops.push("ET");
  const streamContent = `${ops.join("\n")}\n`;
  const streamLength = Buffer.byteLength(streamContent, "latin1");

  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${streamLength} >>\nstream\n${streamContent}endstream\nendobj\n`,
  ];

  const header = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const chunks: Buffer[] = [Buffer.from(header, "latin1")];
  let offset = Buffer.byteLength(header, "latin1");
  const offsets: number[] = [];

  for (const obj of objects) {
    offsets.push(offset);
    const buf = Buffer.from(obj, "latin1");
    chunks.push(buf);
    offset += buf.length;
  }

  const xrefOffset = offset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (const pos of offsets) {
    xrefLines.push(`${String(pos).padStart(10, "0")} 00000 n \n`);
  }
  const trailer =
    `${xrefLines.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(trailer, "latin1"));
  return Buffer.concat(chunks);
}

function escapeRtf(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (ch === "\\" || ch === "{" || ch === "}") out += `\\${ch}`;
    else if (code >= 0x20 && code <= 0x7e) out += ch;
    else if (ch === "\n") out += "\\par ";
    else out += `\\u${code}?`;
  }
  return out;
}

function buildDocContent(title: string, body: string, url?: string | null): string {
  const paras = body
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const parts = [`{\\b\\fs28 ${escapeRtf(title)}}\\par\\par`];
  for (const p of paras) {
    parts.push(`${escapeRtf(p)}\\par`);
  }
  if (url) {
    parts.push(`\\par Reference: ${escapeRtf(url)}\\par`);
  }
  return `{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\fs22 ${parts.join(" ")}}`;
}

/** 生成合法且轻量的 PDF/DOC/TXT 文档附件，供外链发布遇到强制文件上传字段时自动上传。 */
export function generateAttachmentFile(input: GenerateAttachmentInput): string {
  mkdirSync(input.dir, { recursive: true });
  const safeStem = input.fileStem.replace(/[^a-zA-Z0-9._-]+/g, "-") || "attachment";
  const filePath = resolve(input.dir, `${safeStem}.${input.format}`);
  if (input.format === "pdf") {
    writeFileSync(filePath, buildPdfBuffer(input.title, input.body, input.url));
  } else if (input.format === "doc") {
    writeFileSync(filePath, buildDocContent(input.title, input.body, input.url), "utf8");
  } else {
    const lines = [input.title.trim(), "", input.body.trim(), ...(input.url ? ["", `Reference: ${input.url.trim()}`] : [])];
    writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  }
  return filePath;
}
