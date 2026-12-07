// `func` transforms (../../JSON.md, "Transformed reference").
//
// The grammar is parsed exactly - never `eval`ed - so a phantom file cannot run code:
//
//     expr   = term   (("+" | "-") term)*
//     term   = factor (("*" | "/") factor)*
//     factor = number | variable | "(" expr ")" | ("+" | "-") factor

import type { RealArray, Volume } from "./types.js";

export const FUNC_VARIABLES = ["x", "x_min", "x_max", "x_mean", "x_std"] as const;
export type FuncVariable = (typeof FUNC_VARIABLES)[number];
export type FuncOperator = "+" | "-" | "*" | "/";

/** A parsed `func`: a number, a variable, or `[operator, lhs, rhs]`. */
export type FuncAst = number | FuncVariable | [FuncOperator, FuncAst, FuncAst];

const TOKEN = /\s*(?:(?<number>(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|(?<name>[A-Za-z_]\w*)|(?<symbol>[-+*/()]))/y;

function funcError(func: string, message: string): Error {
  return new Error(`Invalid func ${JSON.stringify(func)}: ${message}`);
}

function isVariable(token: unknown): token is FuncVariable {
  return typeof token === "string" && (FUNC_VARIABLES as readonly string[]).includes(token);
}

function tokenize(func: string): (number | string)[] {
  const tokens: (number | string)[] = [];
  let pos = 0;
  while (func.slice(pos).trim() !== "") {
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(func);
    if (!m || !m.groups) throw funcError(func, `unexpected character at position ${pos}`);
    const { number, name, symbol } = m.groups;
    if (number !== undefined) tokens.push(Number.parseFloat(number));
    else if (name !== undefined) {
      if (!isVariable(name)) throw funcError(func, `unknown variable ${name}`);
      tokens.push(name);
    } else tokens.push(symbol);
    pos = TOKEN.lastIndex;
  }
  return tokens;
}

/** Parse a `func` expression. Throws on anything outside the grammar. */
export function parseFunc(func: string): FuncAst {
  const tokens = tokenize(func);
  let pos = 0;
  const current = () => (pos < tokens.length ? tokens[pos] : undefined);
  const next = () => tokens[pos++];

  const binary = (operand: () => FuncAst, ops: string[]): FuncAst => {
    let lhs = operand();
    for (let op = current(); typeof op === "string" && ops.includes(op); op = current()) {
      next();
      lhs = [op as FuncOperator, lhs, operand()];
    }
    return lhs;
  };
  const expr = (): FuncAst => binary(term, ["+", "-"]);
  const term = (): FuncAst => binary(factor, ["*", "/"]);
  const factor = (): FuncAst => {
    const token = next();
    if (typeof token === "number" || isVariable(token)) return token;
    if (token === "(") {
      const inner = expr();
      if (next() !== ")") throw funcError(func, "expected ')'");
      return inner;
    }
    if (token === "+" || token === "-") return [token, 0, factor()];
    throw funcError(func, token === undefined ? "unexpected end" : `unexpected ${JSON.stringify(token)}`);
  };

  const ast = expr();
  if (current() !== undefined) throw funcError(func, `unexpected ${JSON.stringify(current())}`);
  return ast;
}

// ---------------------------------------------------------------------------
// Evaluation: vectorised over the whole volume, in the complex plane if needed
// ---------------------------------------------------------------------------

type Num = number | Float64Array;
/** `im === null` means real. */
interface Value {
  re: Num;
  im: Num | null;
}

/** Statistics a `func` can use. `x_min`/`x_max` compare real parts. */
export interface FuncStats {
  x_min: number;
  x_max: number;
  x_mean: { re: number; im: number };
  x_std: number;
}

export function volumeStats(data: ArrayLike<number>, imag?: ArrayLike<number>): FuncStats {
  const n = data.length;
  let min = Infinity;
  let max = -Infinity;
  let sumRe = 0;
  let sumIm = 0;
  let nan = false;
  for (let i = 0; i < n; i++) {
    const v = data[i];
    if (Number.isNaN(v)) nan = true;
    if (v < min) min = v;
    if (v > max) max = v;
    sumRe += v;
    if (imag) sumIm += imag[i];
  }
  const meanRe = sumRe / n;
  const meanIm = imag ? sumIm / n : 0;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const dr = data[i] - meanRe;
    const di = imag ? imag[i] - meanIm : 0;
    sq += dr * dr + di * di;
  }
  return {
    x_min: nan ? NaN : min,
    x_max: nan ? NaN : max,
    x_mean: { re: meanRe, im: meanIm },
    x_std: Math.sqrt(sq / n),
  };
}

/**
 * Apply a `func` to a map and return the new map (same grid). `x` is the voxel value,
 * `x_min`/`x_max`/`x_mean`/`x_std` statistics of the whole volume. Complex maps are
 * transformed in the complex plane. An expression without `x` still yields a map.
 */
export function applyFunc(func: string | FuncAst, volume: Volume): Volume {
  const ast = typeof func === "string" ? parseFunc(func) : func;
  const { data, imag } = volume;
  const n = data.length;
  const stats = volumeStats(data, imag);
  const vars: Record<FuncVariable, Value> = {
    x: { re: Float64Array.from(data), im: imag ? Float64Array.from(imag) : null },
    x_min: { re: stats.x_min, im: null },
    x_max: { re: stats.x_max, im: null },
    x_mean: { re: stats.x_mean.re, im: imag ? stats.x_mean.im : null },
    x_std: { re: stats.x_std, im: null },
  };
  const result = evaluate(ast, vars, n);

  const Out = data instanceof Float32Array ? Float32Array : Float64Array;
  const fill = (num: Num): RealArray => {
    const out = new Out(n);
    if (typeof num === "number") out.fill(num);
    else out.set(num);
    return out;
  };
  const out: Volume = { shape: [...volume.shape], affine: volume.affine.map((r) => [...r]) as Volume["affine"], data: fill(result.re) };
  if (result.im !== null) out.imag = fill(result.im);
  return out;
}

function evaluate(ast: FuncAst, vars: Record<FuncVariable, Value>, n: number): Value {
  if (typeof ast === "number") return { re: ast, im: null };
  if (typeof ast === "string") return vars[ast];
  const [op, lhs, rhs] = ast;
  return binaryOp(op, evaluate(lhs, vars, n), evaluate(rhs, vars, n), n);
}

function map2(a: Num, b: Num, n: number, f: (x: number, y: number) => number): Num {
  if (typeof a === "number" && typeof b === "number") return f(a, b);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = f(typeof a === "number" ? a : a[i], typeof b === "number" ? b : b[i]);
  }
  return out;
}

function at(v: Num, i: number): number {
  return typeof v === "number" ? v : v[i];
}

function binaryOp(op: FuncOperator, a: Value, b: Value, n: number): Value {
  if (a.im === null && b.im === null) {
    const f =
      op === "+" ? (x: number, y: number) => x + y
      : op === "-" ? (x: number, y: number) => x - y
      : op === "*" ? (x: number, y: number) => x * y
      : (x: number, y: number) => x / y;
    return { re: map2(a.re, b.re, n, f), im: null };
  }
  const ai = a.im ?? 0;
  const bi = b.im ?? 0;
  if (op === "+" || op === "-") {
    const s = op === "+" ? 1 : -1;
    return { re: map2(a.re, b.re, n, (x, y) => x + s * y), im: map2(ai, bi, n, (x, y) => x + s * y) };
  }
  const scalar = [a.re, ai, b.re, bi].every((v) => typeof v === "number");
  const len = scalar ? 1 : n;
  const re = new Float64Array(len);
  const im = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const [p, q, r, s] = [at(a.re, i), at(ai, i), at(b.re, i), at(bi, i)];
    if (op === "*") {
      re[i] = p * r - q * s;
      im[i] = p * s + q * r;
    } else {
      const d = r * r + s * s;
      re[i] = (p * r + q * s) / d;
      im[i] = (q * r - p * s) / d;
    }
  }
  return scalar ? { re: re[0], im: im[0] } : { re, im };
}
