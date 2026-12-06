import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../cli";
import { isHelpRequest, numberFlag, parseCliArgs, textFlag } from "../cliArgs";
import { collectDoctorChecks } from "../doctor";
import { SQLitePoliticalRepository } from "../storage/sqlite";

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (chunk: string) => { stdout += chunk; },
      stderr: (chunk: string) => { stderr += chunk; },
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

describe("CLI help", () => {
  it("accepts the documented direct help aliases", () => {
    const requests: readonly (readonly string[])[] = [[], ["help"], ["--help"], ["-h"]];
    for (const args of requests) expect(isHelpRequest(args)).toBe(true);
  });

  it("does not treat real commands as help", () => {
    expect(isHelpRequest(["doctor"])).toBe(false);
    expect(isHelpRequest(["sync", "--help"])).toBe(false);
  });
});

describe("CLI argument parsing", () => {
  it("supports both --flag value and --flag=value syntax", () => {
    const spaced = parseCliArgs([
      "sync",
      "--db", "./lake.sqlite",
      "--since", "2024",
      "--max-filings", "10",
      "--chamber", "house",
      "--dry-run",
    ]);
    expect(spaced.command).toBe("sync");
    expect(textFlag(spaced.flags, "db")).toBe("./lake.sqlite");
    expect(numberFlag(spaced.flags, "since")).toBe(2024);
    expect(numberFlag(spaced.flags, "max-filings")).toBe(10);
    expect(textFlag(spaced.flags, "chamber")).toBe("house");
    expect(spaced.flags.get("dry-run")).toBe(true);

    const inline = parseCliArgs([
      "sync",
      "--db=./a=b.sqlite",
      "--since=2025",
      "--max-filings=0",
      "--model=google/gemini-3.1-flash-lite",
      "--accept-senate-terms",
    ]);
    expect(inline.command).toBe("sync");
    expect(textFlag(inline.flags, "db")).toBe("./a=b.sqlite");
    expect(numberFlag(inline.flags, "since")).toBe(2025);
    expect(numberFlag(inline.flags, "max-filings")).toBe(0);
    expect(textFlag(inline.flags, "model")).toBe("google/gemini-3.1-flash-lite");
    expect(inline.flags.get("accept-senate-terms")).toBe(true);
  });

  it("supports optional-value --sqlite in bare, spaced, and inline forms", () => {
    expect(parseCliArgs(["download", "--sqlite"]).flags.get("sqlite")).toBe(true);
    expect(parseCliArgs(["download", "--sqlite", "--out", "./dir"]).flags.get("sqlite")).toBe(true);
    expect(parseCliArgs(["download", "--sqlite", "./out.sqlite"]).flags.get("sqlite")).toBe("./out.sqlite");
    expect(parseCliArgs(["download", "--sqlite=./out.sqlite"]).flags.get("sqlite")).toBe("./out.sqlite");
    expect(() => parseCliArgs(["download", "--sqlite="])).toThrow(/--sqlite requires a value/);
  });

  it("rejects unknown commands, unknown flags, prototype keys, and invalid value forms", () => {
    expect(() => parseCliArgs(["bogus"])).toThrow(/Unknown command: bogus/);
    expect(() => parseCliArgs(["sync", "--max-filing", "10"])).toThrow(/Unknown option for sync: --max-filing/);
    expect(() => parseCliArgs(["sync", "--max-filing=10"])).toThrow(/Unknown option for sync: --max-filing/);
    expect(() => parseCliArgs(["status", "--max-filings", "5"])).toThrow(/Unknown option for status: --max-filings/);
    expect(() => parseCliArgs(["doctor", "--verbose"])).toThrow(/Unknown option for doctor: --verbose/);
    expect(() => parseCliArgs(["sync", "--toString", "1"])).toThrow(/Unknown option for sync: --toString/);
    expect(() => parseCliArgs(["sync", "--dry-run=false"])).toThrow(/--dry-run does not take a value/);
    expect(() => parseCliArgs(["sync", "--dry-run", "extra"])).toThrow(/Unexpected argument: extra/);
    expect(() => parseCliArgs(["sync", "--db"])).toThrow(/--db requires a value/);
    expect(() => parseCliArgs(["sync", "--db="])).toThrow(/--db requires a value/);
    expect(() => parseCliArgs(["sync", "--"])).toThrow(/Unexpected argument: --/);

    const badNumber = parseCliArgs(["sync", "--max-filings=-1"]);
    expect(() => numberFlag(badNumber.flags, "max-filings")).toThrow(/non-negative integer/);
    const badFloat = parseCliArgs(["sync", "--max-filings=1.5"]);
    expect(() => numberFlag(badFloat.flags, "max-filings")).toThrow(/non-negative integer/);
  });
});

describe("CLI side-effect safety and read-only commands", () => {
  it("creates zero files on unknown commands, unknown flags, invalid sync flags, or missing DB paths", async () => {
    const temp = await mkdtemp(join(tmpdir(), "congressional-cli-safety-"));
    try {
      const missingDb = join(temp, "typo.sqlite");
      const failingInvocations: readonly { args: readonly string[]; pattern: RegExp }[] = [
        { args: ["bogus"], pattern: /Unknown command: bogus/ },
        { args: ["bogus", "--db", missingDb], pattern: /Unknown command: bogus/ },
        { args: ["sync", "--db", missingDb, "--max-filing", "10"], pattern: /Unknown option for sync: --max-filing/ },
        { args: ["sync", `--db=${missingDb}`, "--max-filing=10"], pattern: /Unknown option for sync: --max-filing/ },
        { args: ["sync", `--db=${missingDb}`, "--chamber=invalid"], pattern: /--chamber must be house, senate, or both/ },
        { args: ["status", "--db", missingDb], pattern: /Database file not found/ },
        { args: ["status", `--db=${missingDb}`], pattern: /Database file not found/ },
        { args: ["audit", "--db", missingDb], pattern: /Database file not found/ },
        { args: ["audit", `--db=${missingDb}`], pattern: /Database file not found/ },
        { args: ["status", `--db=${temp}`], pattern: /Database path is not a file/ },
        { args: ["audit", `--db=${temp}`], pattern: /Database path is not a file/ },
      ];

      for (const invocation of failingInvocations) {
        const out = captureIo();
        const code = await runCli(invocation.args, out.io);
        expect(code).toBe(1);
        expect(out.stderr).toMatch(invocation.pattern);
        expect(await readdir(temp)).toEqual([]);
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("runs status and audit successfully with --db=FILE against an existing database", async () => {
    const temp = await mkdtemp(join(tmpdir(), "congressional-cli-db-"));
    try {
      const dbPath = join(temp, "lake.sqlite");
      const repo = new SQLitePoliticalRepository(dbPath);
      await repo.close();

      const statusOut = captureIo();
      const statusCode = await runCli(["status", `--db=${dbPath}`], statusOut.io);
      expect(statusCode).toBe(0);
      expect(statusOut.stderr).toBe("");
      expect(JSON.parse(statusOut.stdout)).toMatchObject({
        database: dbPath,
        filings: 0,
        trades: 0,
        events: 0,
      });

      const auditOut = captureIo();
      const auditCode = await runCli(["audit", `--db=${dbPath}`], auditOut.io);
      expect(auditOut.stderr).toBe("");
      const auditReport = JSON.parse(auditOut.stdout) as { passed: boolean; findings: unknown[] };
      expect(typeof auditReport.passed).toBe("boolean");
      expect(Array.isArray(auditReport.findings)).toBe(true);
      expect(auditCode).toBe(auditReport.passed ? 0 : 1);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe("CLI doctor", () => {
  it("reports Poppler, Tesseract, Firefox, and API key readiness", async () => {
    const withDefaultFirefox = await collectDoctorChecks({
      commandAvailable: async (command) => command !== "firefox",
      defaultFirefoxPath: () => "/Applications/Firefox.app/Contents/MacOS/firefox",
      env: { OPENROUTER_API_KEY: "ok" },
    });
    expect(withDefaultFirefox).toMatchObject({
      pdftotext: true,
      pdftocairo: true,
      pdftoppm: true,
      tesseract: true,
      firefox: true,
      openrouterKey: true,
      mistralKey: false,
    });

    const withoutFirefox = await collectDoctorChecks({
      commandAvailable: async () => false,
      defaultFirefoxPath: () => undefined,
      env: {},
    });
    expect(withoutFirefox.firefox).toBe(false);
  });
});
