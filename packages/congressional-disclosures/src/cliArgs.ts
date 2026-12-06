export type CliCommand = "doctor" | "download" | "sync" | "status" | "audit";
export type FlagKind = "boolean" | "value" | "optional-value";
export type FlagValue = string | true;

const USAGE_HINT = 'Run "congressional-disclosures --help" for usage.';

export const COMMAND_FLAGS: Readonly<Record<CliCommand, Readonly<Record<string, FlagKind>>>> = {
  doctor: {
    help: "boolean",
  },
  download: {
    help: "boolean",
    out: "value",
    table: "value",
    year: "value",
    sqlite: "optional-value",
  },
  status: {
    help: "boolean",
    db: "value",
  },
  audit: {
    help: "boolean",
    db: "value",
  },
  sync: {
    help: "boolean",
    db: "value",
    since: "value",
    year: "value",
    chamber: "value",
    "cache-dir": "value",
    "legislators-commit": "value",
    "max-filings": "value",
    model: "value",
    "ocr-model": "value",
    "accept-senate-terms": "boolean",
    "firefox-path": "value",
    "dry-run": "boolean",
  },
};

export function isHelpRequest(args: readonly string[]): boolean {
  return args.length === 0 || args[0] === "help" || args[0] === "--help" || args[0] === "-h";
}

export function isCliCommand(value: string): value is CliCommand {
  return Object.prototype.hasOwnProperty.call(COMMAND_FLAGS, value);
}

export function parseCliArgs(args: readonly string[]): { command: CliCommand; flags: Map<string, FlagValue> } {
  const [rawCommand = "help", ...rest] = args;
  if (!isCliCommand(rawCommand)) {
    throw new Error(`Unknown command: ${rawCommand}. ${USAGE_HINT}`);
  }
  const allowedFlags = COMMAND_FLAGS[rawCommand];
  const flags = new Map<string, FlagValue>();
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === undefined) continue;
    if (token === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}. ${USAGE_HINT}`);
    }
    const raw = token.slice(2);
    const eqIndex = raw.indexOf("=");
    const hasInlineValue = eqIndex !== -1;
    const name = hasInlineValue ? raw.slice(0, eqIndex) : raw;
    if (!name) {
      throw new Error(`Unexpected argument: ${token}. ${USAGE_HINT}`);
    }
    const kind = Object.prototype.hasOwnProperty.call(allowedFlags, name) ? allowedFlags[name] : undefined;
    if (kind === undefined) {
      throw new Error(`Unknown option for ${rawCommand}: --${name}. ${USAGE_HINT}`);
    }
    if (hasInlineValue) {
      const inlineValue = raw.slice(eqIndex + 1);
      if (kind === "boolean") {
        throw new Error(`--${name} does not take a value. ${USAGE_HINT}`);
      }
      if (inlineValue.length === 0) {
        throw new Error(`--${name} requires a value. ${USAGE_HINT}`);
      }
      flags.set(name, inlineValue);
      continue;
    }
    if (kind === "boolean") {
      flags.set(name, true);
      continue;
    }
    const next = rest[index + 1];
    if (next !== undefined && !next.startsWith("--") && next !== "-h") {
      if (next.length === 0) {
        throw new Error(`--${name} requires a value. ${USAGE_HINT}`);
      }
      flags.set(name, next);
      index += 1;
      continue;
    }
    if (kind === "optional-value") {
      flags.set(name, true);
      continue;
    }
    throw new Error(`--${name} requires a value. ${USAGE_HINT}`);
  }
  return { command: rawCommand, flags };
}

export function textFlag(flags: Map<string, FlagValue>, name: string, fallback?: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined) return fallback;
  if (value === true || value.length === 0) throw new Error(`--${name} requires a value`);
  return value;
}

export function numberFlag(flags: Map<string, FlagValue>, name: string, fallback?: number): number | undefined {
  const value = textFlag(flags, name, fallback === undefined ? undefined : String(fallback));
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`--${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`--${name} must be a non-negative integer`);
  return parsed;
}
