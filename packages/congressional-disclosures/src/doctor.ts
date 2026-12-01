import { commandAvailable } from "./runtime/poppler";
import { defaultSenateFirefoxPath } from "./sources/senate";

export interface DoctorChecks {
  node: string;
  pdftotext: boolean;
  pdftocairo: boolean;
  pdftoppm: boolean;
  tesseract: boolean;
  firefox: boolean;
  openrouterKey: boolean;
  mistralKey: boolean;
}

export interface DoctorDeps {
  commandAvailable?: (command: string) => Promise<boolean>;
  defaultFirefoxPath?: () => string | undefined;
  env?: NodeJS.ProcessEnv;
}

export async function collectDoctorChecks(deps: DoctorDeps = {}): Promise<DoctorChecks> {
  const hasCommand = deps.commandAvailable ?? commandAvailable;
  const firefoxPath = (deps.defaultFirefoxPath ?? defaultSenateFirefoxPath)();
  const env = deps.env ?? process.env;
  return {
    node: process.versions.node,
    pdftotext: await hasCommand("pdftotext"),
    pdftocairo: await hasCommand("pdftocairo"),
    pdftoppm: await hasCommand("pdftoppm"),
    tesseract: await hasCommand("tesseract"),
    firefox: Boolean(firefoxPath) || await hasCommand("firefox"),
    openrouterKey: Boolean(env.OPENROUTER_API_KEY),
    mistralKey: Boolean(env.MISTRAL_API_KEY),
  };
}
