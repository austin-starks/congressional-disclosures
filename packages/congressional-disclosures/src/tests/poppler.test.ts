import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { PDFDocument, StandardFonts } from "pdf-lib";
import sharp from "sharp";

import {
  commandAvailable,
  DEFAULT_POPPLER_TIMEOUT_MS,
  popplerRenderPages,
} from "../runtime/poppler";

async function twoPagePdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const label of ["Page One", "Page Two"]) {
    const page = pdf.addPage([200, 200]);
    page.drawText(label, { x: 20, y: 100, size: 14, font });
  }
  return Buffer.from(await pdf.save());
}

describe("poppler runtime", () => {
  test("reRender succeeds concurrently after popplerRenderPages cleans up its initial temp directory", async () => {
    if (!(await commandAvailable("pdftoppm"))) return;
    const pdf = await twoPagePdf();
    const pages = await popplerRenderPages(pdf, 72, 48);
    expect(pages).toHaveLength(2);

    const [page1, page2] = pages;
    expect(page1?.reRender).toBeDefined();
    expect(page2?.reRender).toBeDefined();

    const initialMeta1 = await sharp(page1!.image).metadata();
    const [retry1, retry2] = await Promise.all([page1!.reRender!(), page2!.reRender!()]);

    expect(retry1.dpi).toBe(144);
    expect(retry2.dpi).toBe(144);
    const retryMeta1 = await sharp(retry1.image).metadata();
    const retryMeta2 = await sharp(retry2.image).metadata();
    expect(retryMeta1.width).toBeGreaterThan(initialMeta1.width ?? 0);
    expect(retryMeta2.width).toBeGreaterThan(initialMeta1.width ?? 0);
  }, 30_000);

  test("reRender materializes a fresh temp dir for a single page and all subprocesses pass timeout and maxBuffer", async () => {
    const calls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown>; inputDir: string | null }> = [];
    const pngBytes = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 255, g: 255, b: 255 } },
    }).png().toBuffer();

    let mockedPoppler: typeof import("../runtime/poppler") | undefined;
    jest.isolateModules(() => {
      jest.doMock("node:child_process", () => ({
        execFile: (
          file: string,
          args: readonly string[],
          optionsOrCallback: Record<string, unknown> | ((error: Error | null, result?: { stdout: string; stderr: string }) => void),
          maybeCallback?: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
        ) => {
          const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
          const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
          const inputArg = args.find((arg) => arg.endsWith("input.pdf") || arg.endsWith("page.png")) ?? null;
          const inputDir = inputArg ? dirname(inputArg) : null;
          calls.push({ file, args: [...args], options, inputDir });

          if (inputArg && !existsSync(inputArg)) {
            callback?.(new Error(`ENOENT: missing ${inputArg}`));
            return;
          }

          if (file === "pdftoppm") {
            const prefix = args[args.length - 1]!;
            const hasPageRange = args.includes("-f");
            const targets = hasPageRange
              ? [`${prefix}-2.png`]
              : [`${prefix}-1.png`, `${prefix}-2.png`];
            Promise.all(targets.map((target) => writeFile(target, pngBytes)))
              .then(() => callback?.(null, { stdout: "", stderr: "" }))
              .catch((error: unknown) => callback?.(error instanceof Error ? error : new Error(String(error))));
            return;
          }
          if (file === "pdftocairo") {
            const output = args[args.length - 1]!;
            writeFile(output, Buffer.from("%PDF-1.4\n"))
              .then(() => callback?.(null, { stdout: "", stderr: "" }))
              .catch((error: unknown) => callback?.(error instanceof Error ? error : new Error(String(error))));
            return;
          }
          if (file === "pdftotext") {
            callback?.(null, { stdout: "A".repeat(100), stderr: "" });
            return;
          }
          if (file === "tesseract") {
            callback?.(null, { stdout: "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n5\t1\t1\t1\t1\t1\t0\t0\t10\t10\t95\tHello\n", stderr: "" });
            return;
          }
          callback?.(null, { stdout: "", stderr: "" });
        },
      }));
      mockedPoppler = require("../runtime/poppler") as typeof import("../runtime/poppler");
    });

    const poppler = mockedPoppler!;
    const pdf = Buffer.from("%PDF-1.4\n");
    expect(await poppler.popplerReadPath(pdf)).toBe("text_layer");
    expect(await poppler.popplerDecryptPdf(pdf)).toEqual(Buffer.from("%PDF-1.4\n"));
    expect(await poppler.tesseractWords(pngBytes)).toEqual([{ text: "Hello", confidence: 95 }]);

    const rendered = await poppler.popplerRenderPages(pdf, 216, 144, { timeoutMs: 45_000 });
    expect(rendered).toHaveLength(2);
    const initialRenderDirs = new Set(calls.filter((call) => call.file === "pdftoppm").map((call) => call.inputDir));
    expect(initialRenderDirs.size).toBe(1);
    const [initialDir] = [...initialRenderDirs];
    expect(initialDir).toBeTruthy();
    expect(existsSync(initialDir!)).toBe(false);

    const retry = await rendered[1]!.reRender!();
    expect(retry.dpi).toBe(324);

    const retryCalls = calls.filter((call) => call.file === "pdftoppm" && call.args.includes("-f"));
    expect(retryCalls).toHaveLength(2);
    for (const call of retryCalls) {
      expect(call.args).toEqual(expect.arrayContaining(["-f", "2", "-l", "2"]));
      expect(call.inputDir).not.toBe(initialDir);
      expect(existsSync(call.inputDir!)).toBe(false);
      expect(call.options.timeout).toBe(45_000);
      expect(call.options.maxBuffer).toBe(64 * 1024 * 1024);
    }

    const pdftotextCall = calls.find((call) => call.file === "pdftotext");
    expect(pdftotextCall?.options).toMatchObject({ timeout: DEFAULT_POPPLER_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
    const pdftocairoCall = calls.find((call) => call.file === "pdftocairo");
    expect(pdftocairoCall?.options).toMatchObject({ timeout: DEFAULT_POPPLER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    const tesseractCall = calls.find((call) => call.file === "tesseract");
    expect(tesseractCall?.options).toMatchObject({ timeout: DEFAULT_POPPLER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  });
});
