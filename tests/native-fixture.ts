import { mock } from "bun:test";

// Bun shares module mocks between files. Keep one stand-in for the OMP shim;
// native integration tests run in a separate OMP process with real bindings.
mock.module("@oh-my-pi/pi-natives", () => ({
  editInspect: (_mode: string, args: string) => ({ paths: [JSON.parse(args).path], fileOps: [] }),
  Encoding: { DeepSeekV3: "DeepSeekV3" },
  countTokens: (input: string) => Math.ceil(Buffer.byteLength(input) / 3),
}));
