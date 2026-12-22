import { storedDataError, ValidationError } from "../errors.js";
import { pyJsonDumps } from "./py.js";

/**
 * Encode a value as sorted-key JSON, rejecting values JSON cannot hold.
 *
 * @param value (unknown): the value to encode.
 * @return (string): the JSON text.
 */
export function dumps(value: unknown): string {
  try {
    return pyJsonDumps(value, { sortKeys: true });
  } catch (exc) {
    throw new ValidationError(`value is not JSON-serializable: ${(exc as Error).message}`, { cause: exc });
  }
}

/**
 * Decode JSON text this process serialized itself, passing through already-decoded containers and falling back on
 * anything else. Stored data goes through loadsStored, which reports corruption instead of hiding it.
 *
 * @param value (unknown): the value to decode.
 * @param fallback (T): the value to use when absent or undecodable.
 * @return (T): the decoded value.
 */
export function loads<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "object") return value as T;
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/**
 * Decode a persisted *_json field, taking the fallback only when the field is absent or null.
 *
 * A field that is present but does not parse, or holds another JSON shape than the caller expects, is
 * corruption the caller must report rather than read as empty.
 *
 * @param props (Record<string, unknown>): the stored record.
 * @param key (string): the stored field, named in the error when it is malformed.
 * @param fallback (T): the value an absent or null field takes.
 * @param expect ("object" | "array" | undefined): the container the field must hold, or undefined to accept any JSON value.
 * @return (T): the decoded value; throws StoreError when the field is present but does not hold expect.
 */
export function loadsStored<T>(
  props: Record<string, unknown>,
  key: string,
  fallback: T,
  expect?: "object" | "array",
): T {
  if (!(key in props)) return fallback;
  const value = props[key];
  if (value === null || value === undefined) return fallback;
  const holds = expect === undefined ? "a JSON value" : expect === "object" ? "a JSON object" : "a JSON array";
  let decoded: unknown = value;
  if (typeof value === "string") {
    try {
      decoded = JSON.parse(value);
    } catch {
      throw storedDataError(props, key, holds);
    }
  } else if (typeof value !== "object") {
    throw storedDataError(props, key, holds);
  }
  if (
    (expect === "object" && (decoded === null || Array.isArray(decoded) || typeof decoded !== "object")) ||
    (expect === "array" && !Array.isArray(decoded))
  )
    throw storedDataError(props, key, holds);
  return decoded as T;
}
