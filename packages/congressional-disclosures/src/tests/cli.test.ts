import { isHelpRequest } from "../cliArgs";
import { collectDoctorChecks } from "../doctor";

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
