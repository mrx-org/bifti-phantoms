import { describe, expect, it } from "vitest";
import { applyFunc, parseFunc, type Volume } from "../src/index.js";

const affine: Volume["affine"] = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
];
const volume = (data: number[], imag?: number[]): Volume => ({
  shape: [data.length, 1, 1],
  affine,
  data: Float64Array.from(data),
  ...(imag ? { imag: Float64Array.from(imag) } : {}),
});

const x = [1, 2, 3, 6];

describe("func", () => {
  const cases: [string, number[]][] = [
    ["x - 420", x.map((v) => v - 420)],
    ["x * 0.5 + 10", x.map((v) => v * 0.5 + 10)],
    ["(x - x_min) / (x_max - x_min)", x.map((v) => (v - 1) / 5)],
    ["(x - x_mean) / x_std", x.map((v) => (v - 3) / Math.sqrt(3.5))],
    [".5 * x + 1e-3 - -1.5", x.map((v) => 0.5 * v + 1e-3 + 1.5)],
    // Left associative, * / bind tighter than + -.
    ["x - 1 - 1 + 2 * 3 / 2", x.map((v) => v + 1)],
    ["-x * 2", x.map((v) => -v * 2)],
    ["1.E2 + x", x.map((v) => 100 + v)],
    // An expression without x still yields a map.
    ["2", [2, 2, 2, 2]],
  ];
  for (const [func, expected] of cases) {
    it(`follows the grammar: ${func}`, () => {
      const out = applyFunc(func, volume(x));
      expect(out.shape).toEqual([4, 1, 1]);
      expected.forEach((e, i) => expect(out.data[i]).toBeCloseTo(e, 12));
    });
  }

  it("transforms complex maps in the complex plane", () => {
    const out = applyFunc("x * 2", volume([1], [1]));
    expect([out.data[0], out.imag?.[0]]).toEqual([2, 2]);
    const prod = applyFunc("x * x", volume([1, 0], [1, 2]));
    expect([...prod.data]).toEqual([0, -4]);
    expect([...prod.imag!]).toEqual([2, 0]);
    const quot = applyFunc("1 / x", volume([0], [2]));
    expect([quot.data[0], quot.imag?.[0]]).toEqual([0, -0.5]);
  });

  it("keeps Float32 data Float32", () => {
    const v: Volume = { shape: [2, 1, 1], affine, data: Float32Array.from([1, 2]) };
    expect(applyFunc("x + 1", v).data).toBeInstanceOf(Float32Array);
  });

  const invalid = [
    "x ^ 2", "x ** 2", "2x", "sin(x)", "y", "x +", "(x", "x)", "x; x", "0x10", "1j", "",
    "().__class__.__base__.__subclasses__()", "__import__('os').system('ls')", "constructor",
  ];
  for (const func of invalid) {
    it(`rejects ${JSON.stringify(func)}`, () => {
      expect(() => parseFunc(func)).toThrow(/Invalid func/);
    });
  }

  it("parses into a tree", () => {
    expect(parseFunc("x * 0.5 + 10")).toEqual(["+", ["*", "x", 0.5], 10]);
    expect(parseFunc("-(x)")).toEqual(["-", 0, "x"]);
  });
});
