// Compares the loaded example phantoms with the Python reader (fixtures/reference.json,
// written by fixtures/make_reference.py): same grids, same resampling, same func results.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadFromConfig, parsePhantom, type PropertyValue, type Volume } from "../src/index.js";
import { collectWarnings, dataFiles, readJson } from "./helpers.js";

interface Stats {
  sum: number;
  sumsq: number;
  imag_sum?: number;
  samples: [number, number, number, number][];
}
type PropRef = Stats | { constant: number | "inf" };
interface TissueRef {
  shape: [number, number, number];
  affine: number[][];
  density: Stats;
  T1: PropRef;
  T2: PropRef;
  T2dash: PropRef;
  ADC: PropRef;
  dB0: PropRef;
  B1tx: PropRef[];
  B1rx: PropRef[];
}
interface Case {
  json: string;
  reslice_to?: unknown;
  max_substeps?: number;
  tissues: Record<string, TissueRef>;
}

const reference = JSON.parse(
  readFileSync(new URL("./fixtures/reference.json", import.meta.url), "utf8"),
) as Record<string, Case>;
const files = dataFiles();

function close(actual: number, expected: number, what: string) {
  const tol = 1e-9 * Math.max(1, Math.abs(expected));
  expect(Math.abs(actual - expected), `${what}: ${actual} vs ${expected}`).toBeLessThanOrEqual(tol);
}

function checkVolume(volume: Volume, ref: Stats, shape: number[], what: string) {
  expect(volume.shape, what).toEqual(shape);
  let sum = 0;
  let sumsq = 0;
  let imagSum = 0;
  for (let i = 0; i < volume.data.length; i++) {
    const re = volume.data[i];
    const im = volume.imag ? volume.imag[i] : 0;
    sum += re;
    sumsq += re * re + im * im;
    imagSum += im;
  }
  close(sum, ref.sum, `${what} sum`);
  close(sumsq, ref.sumsq, `${what} sumsq`);
  if (ref.imag_sum !== undefined) close(imagSum, ref.imag_sum, `${what} imag sum`);
  const [nx, ny] = volume.shape;
  for (const [x, y, z, value] of ref.samples) {
    close(volume.data[x + nx * (y + ny * z)], value, `${what} at (${x}, ${y}, ${z})`);
  }
}

function checkProp(value: PropertyValue, ref: PropRef, shape: number[], what: string) {
  if ("constant" in ref) {
    expect(value, what).toBe(ref.constant === "inf" ? Infinity : ref.constant);
  } else {
    expect(typeof value, what).toBe("object");
    checkVolume(value as Volume, ref, shape, what);
  }
}

describe("matches the Python reader", () => {
  for (const [name, c] of Object.entries(reference)) {
    it(name, async () => {
      const config = parsePhantom(readJson(c.json), { onWarning: () => {} });
      if (c.reslice_to) {
        config.resliceTo = parsePhantom(
          { ...JSON.parse(readJson(c.json)), reslice_to: c.reslice_to },
          { onWarning: () => {} },
        ).resliceTo;
      }
      const { onWarning } = collectWarnings();
      const phantom = await loadFromConfig(config, files, { onWarning, maxSubsteps: c.max_substeps });

      expect(phantom.tissues.map((t) => t.name)).toEqual(Object.keys(c.tissues));
      for (const tissue of phantom.tissues) {
        const ref = c.tissues[tissue.name];
        const what = `${name} ${tissue.name}`;
        expect(tissue.density.affine.flat()).toEqual(ref.affine.flat());
        checkVolume(tissue.density, ref.density, ref.shape, `${what} density`);
        for (const key of ["T1", "T2", "T2dash", "ADC", "dB0"] as const) {
          checkProp(tissue[key], ref[key], ref.shape, `${what} ${key}`);
        }
        for (const key of ["B1tx", "B1rx"] as const) {
          expect(tissue[key].length, `${what} ${key}`).toBe(ref[key].length);
          tissue[key].forEach((v, i) => checkProp(v, ref[key][i], ref.shape, `${what} ${key}[${i}]`));
        }
      }
    });
  }
});
