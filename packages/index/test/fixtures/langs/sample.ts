import { readFile } from "node:fs/promises";
import * as path from "node:path";
import def, { a as b } from "./other.js";
export { reexported } from "./re.js";

/**
 * Adds two numbers.
 * Second line.
 */
export function add(x: number, y: number): number {
  return helper(x) + y;
}

function helper(v: number): number {
  return Math.abs(v);
}

/** A shape. */
export interface Shape {
  area(): number;
}

export type Id = string;

export enum Color {
  Red,
  Green,
}

export const LIMIT = 10;

export const double = (n: number): number => add(n, n);

export class Circle implements Shape {
  constructor(private r: number) {}

  /** The area. */
  area(): number {
    return compute(this.r);
  }

  static make(): Circle {
    return new Circle(1);
  }
}

namespace Inner {
  export function nested(): void {
    readFile("x");
  }
}
