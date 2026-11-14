import { esc } from "../format.js";

/**
 * The renderer's shared DOM primitives, plus the one template helper every
 * panel builds HTML with. The html tagged template escapes every
 * interpolation by default; the rare trusted fragment is marked with raw()
 * so the escape has to be consciously opted out of, never forgotten.
 */

export const $ = (selector) => document.querySelector(selector);
export const $$ = (selector) => [...document.querySelectorAll(selector)];

const RAW = Symbol("lane.raw");

/** Marks a string as already safe: it lands in the output verbatim. */
export function raw(value) {
  return { [RAW]: String(value ?? "") };
}

function emit(value) {
  if (value == null) return "";
  if (typeof value === "object" && RAW in value) return value[RAW];
  if (Array.isArray(value)) return value.map(emit).join("");
  if (typeof value === "boolean") return value ? "true" : "";
  return esc(typeof value === "object" ? JSON.stringify(value) : String(value));
}

/** A tagged template whose interpolations are escaped unless raw()-marked. */
export function html(strings, ...values) {
  let out = "";
  for (let i = 0; i < strings.length; i += 1) {
    out += strings[i];
    if (i < values.length) out += emit(values[i]);
  }
  return out;
}

