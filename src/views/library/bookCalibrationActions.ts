import type { PageAnchor, PdfFile } from '../../model/types';
import { pdfFilesSignal } from '../../state/appState';
import { putPdfFile } from '../../storage/db';
import { getPdfGlobalOffset } from './libraryModel';

export function computeNudgedBookAnchors(pdf: PdfFile, delta: number): PageAnchor[] {
  const existing = pdf.pageAnchors ?? [];
  if (existing.length > 1) {
    return existing.map((anchor) => ({
      ...anchor,
      pdfPage: Math.max(1, anchor.pdfPage + delta),
    }));
  }

  const nextOffset = getPdfGlobalOffset(pdf) + delta;
  return [
    {
      bookPage: Math.max(1, 1 - nextOffset),
      pdfPage: Math.max(1, 1 + nextOffset),
    },
  ];
}

export async function saveBookAnchors(pdf: PdfFile, nextAnchors: PageAnchor[]): Promise<PdfFile> {
  const sorted = [...nextAnchors].sort((a, b) => a.bookPage - b.bookPage);
  const updatedPdf: PdfFile = {
    ...pdf,
    pageAnchors: sorted,
    updatedAt: Date.now(),
  };
  await putPdfFile(updatedPdf);
  pdfFilesSignal.value = pdfFilesSignal.value.map((p) => (p.id === updatedPdf.id ? updatedPdf : p));
  return updatedPdf;
}

export async function saveMissingBookPages(pdf: PdfFile, nextPages: number[]): Promise<PdfFile> {
  const normalized = Array.from(new Set(nextPages)).sort((a, b) => a - b);
  const updatedPdf: PdfFile = {
    ...pdf,
    missingBookPages: normalized.length > 0 ? normalized : undefined,
    updatedAt: Date.now(),
  };
  await putPdfFile(updatedPdf);
  pdfFilesSignal.value = pdfFilesSignal.value.map((p) => (p.id === updatedPdf.id ? updatedPdf : p));
  return updatedPdf;
}

export async function markBookPageMissing(pdf: PdfFile, bookPage: number): Promise<PdfFile> {
  const existing = pdf.missingBookPages ?? [];
  return saveMissingBookPages(pdf, [...existing, bookPage]);
}

export async function restoreMissingBookPage(pdf: PdfFile, bookPage: number): Promise<PdfFile> {
  const remaining = (pdf.missingBookPages ?? []).filter((page) => page !== bookPage);
  return saveMissingBookPages(pdf, remaining);
}
