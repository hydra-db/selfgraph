import * as nodeModule from "node:module";
import { pathToFileURL } from "node:url";
import type { SelfGraphError } from "../errors.js";
import { Lazy } from "./lazy.js";

const createRequire = nodeModule.createRequire;
const modules = new Map<string, Lazy<unknown>>();

function packageRoot(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/**
 * A module's import.meta.url, or the CommonJS filename's URL when a bundler leaves import.meta empty.
 *
 * @param url (string | undefined): the calling module's import.meta.url.
 * @return (string): a file URL.
 */
export function moduleUrl(url: string | undefined): string {
  return url ?? pathToFileURL(module.filename).href;
}

/**
 * A require bound to the running selfgraph module, built on each call from the module namespace so bundlers leave it alone.
 *
 * @return (NodeJS.Require): the require function.
 */
export function packageRequire(): NodeJS.Require {
  return createRequire(moduleUrl(import.meta.url));
}

/**
 * Import a package at run time from a name bundlers cannot follow, falling back to packageRequire when a bundler's stub raised MODULE_NOT_FOUND.
 *
 * @param name (string): the package specifier.
 * @return (Promise<T>): the module namespace.
 */
export async function runtimeImport<T = unknown>(name: string): Promise<T> {
  try {
    return await import(/* webpackIgnore: true */ /* @vite-ignore */ name);
  } catch (exc) {
    if ((exc as { code?: string })?.code !== "MODULE_NOT_FOUND" || !isMissing(exc, name)) throw exc;
    const mod = packageRequire()(name);
    return (mod?.__esModule ? mod : { ...mod, default: mod }) as T;
  }
}

export function isMissing(exc: unknown, name: string): boolean {
  const err = exc as { code?: string; message?: string };
  return (
    (err?.code === "ERR_MODULE_NOT_FOUND" || err?.code === "MODULE_NOT_FOUND") &&
    typeof err.message === "string" &&
    err.message.includes(packageRoot(name))
  );
}

/**
 * Import an optional peer dependency once, raising ErrorClass when it is not installed and surfacing any other load error unchanged.
 *
 * @param name (string): the package name.
 * @param message (string): the error message when the package is not installed.
 * @param ErrorClass (typeof SelfGraphError): the SelfGraph error type to raise.
 * @return (T): the module namespace.
 */
export async function loadOptional<T = unknown>(
  name: string,
  message: string,
  ErrorClass: typeof SelfGraphError,
): Promise<T> {
  let module = modules.get(name);
  if (module === undefined) {
    module = new Lazy(() => runtimeImport(name));
    modules.set(name, module);
  }
  try {
    return (await module.get()) as T;
  } catch (exc) {
    if (isMissing(exc, name)) throw new ErrorClass(message, { cause: exc, code: "missing_package" });
    throw exc;
  }
}
