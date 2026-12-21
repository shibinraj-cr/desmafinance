/**
 * REPRINT the stored PDFs of India-company (DIPL) invoices issued before the
 * GSTIN was printed, so they carry "GSTIN: …" under the address like every
 * invoice issued since. Domestic and export alike; UAE (DLLC) invoices are
 * never touched.
 *
 * For each DIPL invoice whose snapshot has no GSTIN:
 *   - the "original" PDF is built again from what was frozen at issue
 *     (Invoice.snapshot + the invoice row, via src/lib/invoices/rebuild.ts,
 *     as "Correct number" does) with the company's GSTIN from Invoice
 *     settings and the entity's CURRENT signature;
 *   - a cancelled invoice's "CANCELLED" copy is stamped again on the new
 *     original, with the same "CANCELLED on <date>: <reason>" line;
 *   - the GSTIN is added to the snapshot's issuer, so a re-run skips it and a
 *     later number correction keeps it;
 *   - an AuditLog row (action REPRINT) keeps the old and new file hashes.
 *
 * Every invoice is CHECKED before anything is written, and skipped unless the
 * rebuilt file matches the stored one apart from the GSTIN line:
 *   - the same text, word for word, once "GSTIN: <number>" is taken out
 *     (number, date, candidate, amounts, bank lines, everything printed);
 *   - the same images (logo, signature), compared byte for byte;
 *   - for a cancelled invoice, the stored CANCELLED copy must read as the old
 *     original plus the line this script would stamp.
 *
 * DRY-RUN by default: writes nothing to the database. It prints one line per
 * invoice and writes a few rebuilt PDFs (not stored) to OUT_DIR to look at.
 *
 *   ENV_FILE=../DesGro/.env OUT_DIR=/some/dir npx tsx prisma/reprint-invoices-gstin.ts
 *   ... ONLY=D/DIPL/26-27/0712 COMMIT=1 npx tsx prisma/reprint-invoices-gstin.ts   # one first
 *   ... COMMIT=1 npx tsx prisma/reprint-invoices-gstin.ts                          # the rest
 *
 * Env: ENV_FILE (path to the .env), OUT_DIR, COMMIT=1, ONLY (comma-separated
 * invoice numbers, either year style), SAMPLES (preview PDFs, default 3).
 *
 * No names in source or output (public repo). The .env DATABASE_URL is
 * PRODUCTION: read the dry run in full before COMMIT=1.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "dotenv";
import { PDFDocument, PDFDict, PDFName, PDFRawStream } from "pdf-lib";
import { PrismaClient, type Prisma } from "@prisma/client";
import { isGstin, sameInvoiceNumber } from "../src/lib/invoices/core";
import { gstStateOfGstin } from "../src/lib/invoices/gst-states";
import { buildCandidateInvoicePdf, stampWatermark } from "../src/lib/invoices/pdf";
import { pdfInputFromIssued, type InvoiceSnapshot } from "../src/lib/invoices/rebuild";
import { lockLedgerRow } from "../src/lib/invoices/ledger-lock";
import { fromPrismaDate, istDateString, todayIst } from "../src/lib/lead-pulse-dates";
import { STAMP_FONT_PUBLIC_PATH } from "../src/lib/esign/font";

config({ path: process.env.ENV_FILE ?? ".env" });
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set. Pass ENV_FILE=<path to the .env>.");
  process.exit(1);
}
const prisma = new PrismaClient();

const COMMIT = process.env.COMMIT === "1";
const OUT_DIR = process.env.OUT_DIR ?? path.join(process.cwd(), "tmp-reprint-invoices-gstin");
const ONLY = (process.env.ONLY ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const SAMPLES = Math.max(0, Number(process.env.SAMPLES ?? 3) || 0);
const REASON = "GSTIN added under the company address; nothing else changed (admin script)";
const VIA = "prisma/reprint-invoices-gstin.ts";

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const short = (h: string | null | undefined) => (h ? `${h.slice(0, 12)}…` : "—");
const lines: string[] = [];
const out = (...a: unknown[]) => {
  const s = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  lines.push(s);
  console.log(s);
};

// ── reading a PDF back ───────────────────────────────────────────────────────

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjs: PdfJs | null = null;
let standardFontDataUrl = "";

async function loadPdfJs(): Promise<PdfJs> {
  if (pdfjs) return pdfjs;
  const lib = await import("pdfjs-dist/legacy/build/pdf.mjs");
  lib.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs")).href;
  standardFontDataUrl = path.join(path.dirname(require.resolve("pdfjs-dist/package.json")), "standard_fonts") + path.sep;
  pdfjs = lib;
  return lib;
}

/** Every page's text as pdf.js reads it, whitespace removed, plus the page count. */
async function textOf(bytes: Uint8Array): Promise<{ text: string; pages: number }> {
  const lib = await loadPdfJs();
  // pdf.js takes ownership of the buffer it is given: pass a copy.
  const doc = await lib.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, standardFontDataUrl, verbosity: 0 }).promise;
  let text = "";
  for (let i = 1; i <= doc.numPages; i++) {
    const { items } = await (await doc.getPage(i)).getTextContent();
    text += items.map((it) => ("str" in it ? it.str : "")).join("");
  }
  const pages = doc.numPages;
  await doc.destroy();
  return { text: norm(text), pages };
}

const norm = (s: string) => s.replace(/\s+/g, "");

/** Hashes of every image drawn on the pages (logo, signature), sorted. */
async function imagesOf(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const hashes: string[] = [];
  for (const page of doc.getPages()) {
    const xobjects = page.node.Resources()?.lookupMaybe(PDFName.of("XObject"), PDFDict);
    if (!xobjects) continue;
    for (const [, ref] of xobjects.entries()) {
      const obj = doc.context.lookup(ref);
      if (obj instanceof PDFRawStream && String(obj.dict.get(PDFName.of("Subtype"))) === "/Image") hashes.push(sha256(obj.contents));
    }
  }
  return hashes.sort();
}

function slashDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

// ── one invoice ──────────────────────────────────────────────────────────────

const INVOICE_SELECT = {
  id: true,
  number: true,
  status: true,
  kind: true,
  entityCode: true,
  invoiceDate: true,
  issuedAt: true,
  transactionId: true,
  currency: true,
  billToName: true,
  billToAddress: true,
  description: true,
  placeOfSupply: true,
  taxableAmount: true,
  cgst: true,
  sgst: true,
  igst: true,
  totalAmount: true,
  receivedInr: true,
  snapshot: true,
  cancelledAt: true,
  cancelReason: true,
} satisfies Prisma.InvoiceSelect;
type Row = Prisma.InvoiceGetPayload<{ select: typeof INVOICE_SELECT }>;

type Assets = {
  gstin: string;
  signature: { bytes: Uint8Array; mime: string } | null;
  logo: Uint8Array;
  font: Uint8Array;
};

type Plan = {
  row: Row;
  snap: InvoiceSnapshot;
  original: { bytes: Uint8Array; sha: string };
  cancelled: { sha: string } | null;
  pdf: Uint8Array;
  stamped: Uint8Array | null;
};

/** Build the new files and check them against the stored ones. A string = why it is skipped. */
async function plan(row: Row, files: Array<{ kind: string; bytes: Uint8Array; sha256: string }>, a: Assets): Promise<Plan | string> {
  const snap = row.snapshot as unknown as InvoiceSnapshot | null;
  if (!snap?.layout || !snap.issuer) return "no snapshot to rebuild from";
  if (snap.layout === "dllc") return `snapshot layout is ${snap.layout}`;
  const originalFile = files.find((f) => f.kind === "original");
  if (!originalFile) return "no stored original PDF";
  const original = { bytes: new Uint8Array(originalFile.bytes), sha: originalFile.sha256 };
  if (sha256(original.bytes) !== original.sha) return "the stored original doesn't match its own hash";
  const cancelledFile = files.find((f) => f.kind === "cancelled") ?? null;
  if (row.status === "cancelled" && !cancelledFile) return "cancelled, but no CANCELLED copy is stored";
  if (row.status !== "cancelled" && cancelledFile) return `status ${row.status} but a CANCELLED copy is stored`;
  if (snap.issuer.headerLines.toUpperCase().includes(a.gstin)) return "already shows the GSTIN in its address lines";

  const pdf = await buildCandidateInvoicePdf(
    pdfInputFromIssued(row, snap, {
      number: row.number,
      invoiceDate: fromPrismaDate(row.invoiceDate),
      entityGstin: a.gstin,
      signature: a.signature,
      logoPng: a.logo,
      unicodeFont: a.font,
    }),
  );

  const [oldText, newText, oldImages, newImages] = await Promise.all([textOf(original.bytes), textOf(pdf), imagesOf(original.bytes), imagesOf(pdf)]);
  const gstinLine = norm(`GSTIN: ${a.gstin}`);
  if (oldText.text.includes(gstinLine)) return "the stored PDF already prints the GSTIN";
  if (!newText.text.includes(gstinLine)) return "the rebuilt PDF doesn't print the GSTIN";
  if (oldText.pages !== 1 || newText.pages !== 1) return `page count ${oldText.pages} → ${newText.pages}`;
  if (newText.text.replace(gstinLine, "") !== oldText.text) return `text differs from the stored PDF beyond the GSTIN line (${firstDiff(oldText.text, newText.text.replace(gstinLine, ""))})`;
  if (oldImages.join() !== newImages.join()) {
    return `images differ from the stored PDF (${oldImages.length} → ${newImages.length}): the signature or logo changed since it was issued`;
  }

  let stamped: Uint8Array | null = null;
  if (cancelledFile) {
    if (!row.cancelledAt || !row.cancelReason) return "cancelled, but the cancel date or reason is missing";
    const note = `CANCELLED on ${slashDate(istDateString(row.cancelledAt))}: ${row.cancelReason}`;
    const oldStamped = await textOf(new Uint8Array(cancelledFile.bytes));
    // stampWatermark writes "?" for what Helvetica can't draw; compare with the same note.
    const safeNote = note.replace(/[^\x20-\x7E]/g, "?");
    if (oldStamped.text !== oldText.text + norm(`CANCELLED${safeNote}`)) {
      return "the stored CANCELLED copy doesn't read as the original plus its cancel line";
    }
    stamped = await stampWatermark(pdf, "CANCELLED", note);
    const newStamped = await textOf(stamped);
    if (newStamped.text !== newText.text + norm(`CANCELLED${safeNote}`)) return "the re-stamped CANCELLED copy doesn't read as expected";
  }
  return { row, snap, original, cancelled: cancelledFile ? { sha: cancelledFile.sha256 } : null, pdf, stamped };
}

/** Where two texts first part, as a short "…old… / …new…" hint (no full names in the report). */
function firstDiff(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return `at character ${i}: stored "${a.slice(i, i + 12)}" / rebuilt "${b.slice(i, i + 12)}"`;
}

async function connect() {
  for (let attempt = 1; ; attempt++) {
    try {
      await prisma.$connect();
      return;
    } catch (e) {
      if (attempt >= 4) throw e;
      out(`Database not reachable (attempt ${attempt}); retrying in 5 s…`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  out(`Mode: ${COMMIT ? "COMMIT (writes)" : "DRY RUN (no writes)"} · today (IST) ${todayIst()}${ONLY.length ? ` · ONLY ${ONLY.join(", ")}` : ""}`);
  await connect();

  const entity = await prisma.invoiceEntity.findUnique({
    where: { code: "DIPL" },
    select: { legalName: true, gstin: true, signaturePng: true, signatureMime: true, updatedAt: true },
  });
  const gstin = entity?.gstin?.trim().toUpperCase() ?? "";
  if (!entity || !isGstin(gstin) || !gstStateOfGstin(gstin)) {
    out("STOP: the India company has no valid GSTIN in Invoice settings. Save it there first.");
    return;
  }
  const signatureChanges = await prisma.auditLog.findMany({
    where: { entityType: "InvoiceEntity", entityId: "DIPL", action: "UPDATE" },
    select: { createdAt: true, changes: true },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  const lastSignatureChange = signatureChanges.find((r) => r.changes && typeof r.changes === "object" && "signature" in r.changes)?.createdAt ?? null;
  out("");
  out(`India company GSTIN (from Invoice settings): ${gstin}  (state ${gstStateOfGstin(gstin)!.name})`);
  out(`Signature on file: ${entity.signaturePng ? `${entity.signatureMime}, last replaced ${lastSignatureChange?.toISOString() ?? "before the audit log"}` : "none"}`);

  const read = (p: string) => readFile(path.join(process.cwd(), "public", p)).then((b) => new Uint8Array(b));
  const [logo, font] = await Promise.all([read("desma-logo.png"), read(STAMP_FONT_PUBLIC_PATH)]);
  const assets: Assets = {
    gstin,
    signature: entity.signaturePng && entity.signatureMime ? { bytes: new Uint8Array(entity.signaturePng), mime: entity.signatureMime } : null,
    logo,
    font,
  };

  const all = await prisma.invoice.findMany({ where: { entityCode: "DIPL" }, select: INVOICE_SELECT, orderBy: [{ issuedAt: "asc" }] });
  const unmatched = ONLY.filter((n) => !all.some((r) => sameInvoiceNumber(r.number, n)));
  if (unmatched.length) out(`WARNING: no DIPL invoice is numbered ${unmatched.join(", ")}.`);
  const scoped = ONLY.length ? all.filter((r) => ONLY.some((n) => sameInvoiceNumber(r.number, n))) : all;
  const alreadyDone = scoped.filter((r) => (r.snapshot as unknown as InvoiceSnapshot | null)?.issuer?.gstin);
  const todo = scoped.filter((r) => !alreadyDone.includes(r));
  out(`DIPL invoices: ${all.length} in all; ${scoped.length} in scope; ${alreadyDone.length} already carry the GSTIN; ${todo.length} to check.`);
  out("");

  mkdirSync(OUT_DIR, { recursive: true });
  const ready: Plan[] = [];
  const skipped: string[] = [];
  const sampled = new Set<string>();
  for (const row of todo) {
    const files = await prisma.invoiceFile.findMany({ where: { invoiceId: row.id }, select: { kind: true, bytes: true, sha256: true } });
    const head = `${row.number}  ${row.status.padEnd(9)} ${row.kind}  dated ${fromPrismaDate(row.invoiceDate)}  issued ${row.issuedAt.toISOString().slice(0, 10)}`;
    let p: Plan | string;
    try {
      p = await plan(row, files, assets);
    } catch (e) {
      p = `error while checking: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (typeof p === "string") {
      skipped.push(row.number);
      out(`SKIP  ${head}  — ${p}`);
      continue;
    }
    ready.push(p);
    out(`OK    ${head}  — text ✓ images ✓${p.stamped ? " CANCELLED copy ✓" : ""}  original ${short(p.original.sha)} → ${short(sha256(p.pdf))}`);
    // A few previews to look at: one per kind and status first.
    const key = `${row.kind}-${row.status}`;
    if (sampled.size < SAMPLES && !sampled.has(key)) {
      sampled.add(key);
      const safe = row.number.replace(/[\\/:*?"<>|\s]+/g, "-");
      writeFileSync(path.join(OUT_DIR, `${safe}-reprinted-preview.pdf`), p.pdf);
      if (p.stamped) writeFileSync(path.join(OUT_DIR, `${safe}-reprinted-CANCELLED-preview.pdf`), p.stamped);
    }
  }

  out("");
  out(`Checked ${todo.length}: ${ready.length} ready to reprint, ${skipped.length} skipped${skipped.length ? ` (${skipped.join(", ")})` : ""}.`);
  if (sampled.size) out(`Preview PDFs (not stored) in ${OUT_DIR}`);
  if (!ready.length) {
    out("Nothing to write.");
    return;
  }
  if (!COMMIT) {
    out("");
    out("Dry run only. Re-run with COMMIT=1 to store the reprinted files (ONLY=<number> to do one first).");
    return;
  }

  // ── write, one invoice per transaction ───────────────────────────────────
  out("");
  let done = 0;
  for (const p of ready) {
    try {
      await prisma.$transaction(
        async (tx) => {
          // The same first lock as issuing, cancelling and correcting a number.
          await lockLedgerRow(tx, p.row.transactionId);
          const fresh = await tx.invoice.findUniqueOrThrow({
            where: { id: p.row.id },
            select: { number: true, status: true, snapshot: true, files: { select: { kind: true, sha256: true } } },
          });
          const freshSnap = fresh.snapshot as unknown as InvoiceSnapshot;
          const sha = (k: string) => fresh.files.find((f) => f.kind === k)?.sha256 ?? null;
          if (fresh.number !== p.row.number) throw new Error(`renumbered to ${fresh.number} meanwhile`);
          if (fresh.status !== p.row.status) throw new Error(`status changed to ${fresh.status} meanwhile`);
          if (freshSnap.issuer?.gstin) throw new Error("already reprinted meanwhile");
          if (sha("original") !== p.original.sha || sha("cancelled") !== (p.cancelled?.sha ?? null)) throw new Error("its stored files changed meanwhile");

          const newSha = sha256(p.pdf);
          await tx.invoiceFile.update({
            where: { invoiceId_kind: { invoiceId: p.row.id, kind: "original" } },
            data: { bytes: Buffer.from(p.pdf), sha256: newSha },
          });
          const newCancelledSha = p.stamped ? sha256(p.stamped) : null;
          if (p.stamped) {
            await tx.invoiceFile.update({
              where: { invoiceId_kind: { invoiceId: p.row.id, kind: "cancelled" } },
              data: { bytes: Buffer.from(p.stamped), sha256: newCancelledSha! },
            });
          }
          const snapshot = { ...freshSnap, issuer: { ...freshSnap.issuer, gstin } } satisfies InvoiceSnapshot;
          await tx.invoice.update({ where: { id: p.row.id }, data: { snapshot: snapshot as unknown as Prisma.InputJsonValue } });
          await tx.auditLog.create({
            data: {
              entityType: "Invoice",
              entityId: p.row.id,
              action: "REPRINT",
              userId: null,
              changes: {
                number: p.row.number,
                gstin,
                reason: REASON,
                via: VIA,
                previousSha256: { original: p.original.sha, cancelled: p.cancelled?.sha ?? null },
                sha256: { original: newSha, cancelled: newCancelledSha },
                transactionId: p.row.transactionId,
              },
            },
          });
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
      done++;
      out(`DONE  ${p.row.number}`);
    } catch (e) {
      out(`FAIL  ${p.row.number}  — ${e instanceof Error ? e.message : String(e)}; nothing written for it`);
    }
  }
  out("");
  out(`Reprinted ${done} of ${ready.length}. Each has an audit REPRINT row with its old and new file hashes.`);
}

main()
  .catch((e) => {
    out(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      mkdirSync(OUT_DIR, { recursive: true });
      writeFileSync(path.join(OUT_DIR, `reprint-gstin-${COMMIT ? "commit" : "dryrun"}.txt`), lines.join("\n") + "\n");
    } catch {
      /* the console already has it */
    }
    await prisma.$disconnect();
  });
