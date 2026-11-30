import { afterEach, describe, expect, it, vi } from "vitest";
import { evalFormatBuiltin } from "./format-builtins.js";

describe("query format builtins in browser mode", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("encodes Unicode as UTF-8 before browser base64 conversion", () => {
    vi.stubGlobal("Buffer", undefined);

    expect(evalFormatBuiltin("✓ café 😀", "@base64")).toEqual([
      "4pyTIGNhZsOpIPCfmIA=",
    ]);
  });

  it("decodes browser base64 bytes using defined UTF-8 replacement", () => {
    vi.stubGlobal("Buffer", undefined);

    expect(evalFormatBuiltin("4pyTIGNhZsOpIPCfmIA=", "@base64d")).toEqual([
      "✓ café 😀",
    ]);
    expect(evalFormatBuiltin("/w==", "@base64d")).toEqual(["�"]);
  });

  it("stringifies non-strings and rejects invalid @base64d", () => {
    vi.stubGlobal("Buffer", undefined);

    const obj = Object.assign(Object.create(null), { a: "é" });
    expect(evalFormatBuiltin(obj, "@base64")).toEqual(["eyJhIjoiw6kifQ=="]);
    expect(evalFormatBuiltin(obj, "@text")).toEqual(['{"a":"é"}']);
    expect(() => evalFormatBuiltin("Not base64 data", "@base64d")).toThrow(
      'string ("Not base64...) is not valid base64 data',
    );
    expect(() => evalFormatBuiltin(1, "@base64d")).toThrow(
      'string ("1") trailing base64 byte found',
    );
  });
});
