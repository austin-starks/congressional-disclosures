import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import sharp from "sharp";

import type { HouseReadPath, OrientationWord, PdfDecrypt, ScanPageImages } from "../extraction";

const execute = promisify(execFile);

export const DEFAULT_POPPLER_TIMEOUT_MS = 120_000;
const COMMAND_CHECK_TIMEOUT_MS = 10_000;
const PDFTOTEXT_MAX_BUFFER = 32 * 1024 * 1024;
const POPPLER_MAX_BUFFER = 64 * 1024 * 1024;

export interface PopplerOptions {
  timeoutMs?: number;
}

async function withPdfFiles<T>(pdf: Buffer, run: (input: string, directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "congressional-disclosures-"));
  const input = join(directory, "input.pdf");
  try {
    await writeFile(input, pdf);
    return await run(input, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function commandAvailable(command: string): Promise<boolean> {
  for (const versionFlag of ["--version", "-v"]) {
    try {
      await execute(command, [versionFlag], { timeout: COMMAND_CHECK_TIMEOUT_MS });
      return true;
    } catch { /* try the other conventional flag */ }
  }
  return false;
}

/** Classify by the real text Poppler can extract, not by pdf-lib's encrypted-page metadata. */
export async function popplerReadPath(pdf: Buffer, options?: PopplerOptions): Promise<HouseReadPath> {
  const timeout = options?.timeoutMs ?? DEFAULT_POPPLER_TIMEOUT_MS;
  return withPdfFiles(pdf, async (input) => {
    const { stdout } = await execute("pdftotext", ["-layout", input, "-"], {
      timeout,
      maxBuffer: PDFTOTEXT_MAX_BUFFER,
    });
    const letters = stdout.replace(/[^A-Za-z]/g, "").length;
    return letters >= 80 ? "text_layer" : "page_image_ocr";
  });
}

/** Rewrites even RC4-encrypted input as an unencrypted PDF using Poppler's renderer. */
export const popplerDecryptPdf: PdfDecrypt = async (pdf) => withPdfFiles(pdf, async (input, directory) => {
  const output = join(directory, "decrypted.pdf");
  await execute("pdftocairo", ["-pdf", input, output], {
    timeout: DEFAULT_POPPLER_TIMEOUT_MS,
    maxBuffer: POPPLER_MAX_BUFFER,
  });
  return readFile(output);
});

async function renderAtDpi(
  input: string,
  directory: string,
  dpi: number,
  options?: { pageNumber?: number; timeoutMs?: number },
): Promise<Buffer[]> {
  const pageSuffix = options?.pageNumber !== undefined ? `-p${options.pageNumber}` : "";
  const prefix = join(directory, `page-${dpi}${pageSuffix}`);
  const args = [
    "-png",
    "-r",
    String(dpi),
    ...(options?.pageNumber !== undefined ? ["-f", String(options.pageNumber), "-l", String(options.pageNumber)] : []),
    input,
    prefix,
  ];
  await execute("pdftoppm", args, {
    timeout: options?.timeoutMs ?? DEFAULT_POPPLER_TIMEOUT_MS,
    maxBuffer: POPPLER_MAX_BUFFER,
  });
  const expectedPrefix = `page-${dpi}${pageSuffix}-`;
  const names = (await readdir(directory))
    .filter((name) => name.startsWith(expectedPrefix) && name.endsWith(".png"))
    .sort((left, right) => {
      const numberOf = (name: string): number => Number(/-(\d+)\.png$/.exec(name)?.[1] ?? 0);
      return numberOf(left) - numberOf(right);
    });
  return Promise.all(names.map((name) => readFile(join(directory, name))));
}

/** Render every PDF page at independent OCR/check resolutions, with a higher-resolution retry. */
export async function popplerRenderPages(
  pdf: Buffer,
  dpi = 216,
  checkDpi = 144,
  options?: PopplerOptions,
): Promise<ScanPageImages[]> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_POPPLER_TIMEOUT_MS;
  const pdfCopy = Buffer.from(pdf);
  return withPdfFiles(pdfCopy, async (input, directory) => {
    const [images, checks] = await Promise.all([
      renderAtDpi(input, directory, dpi, { timeoutMs }),
      renderAtDpi(input, directory, checkDpi, { timeoutMs }),
    ]);
    if (images.length === 0 || images.length !== checks.length) {
      throw new Error(`Poppler rendered ${images.length} OCR pages and ${checks.length} check pages`);
    }
    return images.map((image, index): ScanPageImages => {
      const pageNumber = index + 1;
      return {
        image,
        checkImage: checks[index]!,
        reRender: async () => {
          const retryDpi = Math.max(dpi + 72, Math.round(dpi * 1.5));
          const retryCheckDpi = Math.max(checkDpi + 72, Math.round(checkDpi * 1.5));
          return withPdfFiles(pdfCopy, async (retryInput, retryDirectory) => {
            const [retryImages, retryChecks] = await Promise.all([
              renderAtDpi(retryInput, retryDirectory, retryDpi, { pageNumber, timeoutMs }),
              renderAtDpi(retryInput, retryDirectory, retryCheckDpi, { pageNumber, timeoutMs }),
            ]);
            const retryImage = retryImages[0];
            const retryCheck = retryChecks[0];
            if (!retryImage || !retryCheck) throw new Error(`Poppler did not re-render page ${pageNumber}`);
            return { image: retryImage, checkImage: retryCheck, dpi: retryDpi };
          });
        },
      };
    });
  });
}

export async function rotateImage(image: Buffer, rotation: 90 | 180 | 270): Promise<Buffer> {
  return sharp(image).rotate(rotation).png().toBuffer();
}

/** Tesseract's word-level orientation evidence from a PNG. */
export async function tesseractWords(image: Buffer, options?: PopplerOptions): Promise<OrientationWord[]> {
  const timeout = options?.timeoutMs ?? DEFAULT_POPPLER_TIMEOUT_MS;
  const directory = await mkdtemp(join(tmpdir(), "congressional-disclosures-tesseract-"));
  const input = join(directory, "page.png");
  try {
    await writeFile(input, image);
    const { stdout } = await execute("tesseract", [input, "stdout", "tsv"], {
      timeout,
      maxBuffer: POPPLER_MAX_BUFFER,
    });
    const lines = stdout.split(/\r?\n/).slice(1);
    return lines.flatMap((line): OrientationWord[] => {
      const cells = line.split("\t");
      const confidence = Number(cells[10]);
      const text = (cells[11] ?? "").trim();
      return text && Number.isFinite(confidence) ? [{ text, confidence }] : [];
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
