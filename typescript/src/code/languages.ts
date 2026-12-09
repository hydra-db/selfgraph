import data from "../../../src/selfgraph/code/languages.json";

export interface GrammarSpec {
  pypi: string;
  module: string;
  function: string;
  npm: string;
  wasm: string;
  version: string;
}

export interface HeadRule {
  through: string[];
  names: string[];
  call?: boolean;
}

export type DeclarationSpec =
  | string
  | {
      kind?: string;
      field?: string;
      kinds?: Record<string, string>;
      requires?: string;
      tokens?: Record<string, string>;
      name?: string;
      name_types?: string[];
      head?: HeadRule;
      prefix?: string;
    };

export interface CallSpec {
  chains?: boolean;
  setters?: boolean;
  field?: string;
  types?: string[];
  capitalized?: boolean;
  until?: string;
  prefix?: string[];
}

export interface ImportStep {
  field?: string;
  types?: string[];
  fieldless?: boolean;
  descendants?: string[];
}

export interface ImportRule {
  steps?: ImportStep[];
  unwrap?: Record<string, string | null>;
  rest?: boolean;
}

export interface RequireSpec {
  callees: Record<string, boolean>;
  argument: string;
  types: string[];
}

export interface ModuleSpec {
  separator?: string;
  relative?: string;
  suffixes?: string[];
  search?: string[];
  local?: string;
  directory?: boolean;
  compiled?: string;
  configs?: string[];
  anchors?: Record<string, string>;
  markers?: string[];
  packages?: string[];
  index?: string[];
  transitive?: boolean;
  includes?: boolean;
  version?: string;
  stdlib?: string[];
}

export interface ResolveSpec {
  queries?: string[];
  self?: string[];
  super?: string[];
  split?: string;
  implicit?: boolean;
  private_class_scope?: boolean;
  static?: boolean;
  package?: string;
  constructors?: string[];
  field_prefix?: string;
  modules?: ModuleSpec;
  implicit_fields?: boolean;
  namespaces?: string;
  absolute?: string;
  lexical_members?: boolean;
  suffixes?: string;
  builtins?: string[];
  package_vars?: boolean;
  traits?: boolean;
  shadows?: boolean;
  overloads?: boolean;
  extensions?: boolean;
  enclosing?: boolean;
  companions?: boolean;
  linearized?: boolean;
}

export interface LanguageSpec {
  id: string;
  name: string;
  extensions: string[];
  headers?: { from: string; extensions: string[]; syntax: string };
  macros?: string[];
  preprocessor?: boolean;
  branches?: boolean;
  grammar: GrammarSpec | null;
  tables?: string;
  modules?: string;
  declarations?: Record<string, DeclarationSpec>;
  elixir?: { call: string; modules: string[]; functions: string[] };
  calls?: Record<string, CallSpec | null>;
  imports?: Record<string, ImportRule>;
  require?: RequireSpec;
  relative?: string;
  arguments?: { lists: string[]; lambdas: string[] };
  resolve?: ResolveSpec;
}

export interface LanguageData {
  version: number;
  runtime: { pypi: string; npm: string; pypi_version: string; npm_version: string };
  types: Record<string, string>;
  method_owners: string[];
  excerpts: { declaration: number; call: number; import: number; signature: number; callee: number };
  http: { methods: string[]; verbs: Record<string, string>; slash: string[] };
  languages: LanguageSpec[];
}

export const DATA = data as unknown as LanguageData;
export const LANGUAGES: ReadonlyMap<string, LanguageSpec> = new Map(DATA.languages.map((lang) => [lang.id, lang]));
const BY_EXTENSION = new Map(DATA.languages.flatMap((lang) => lang.extensions.map((ext) => [ext, lang] as const)));

/**
 * The language a file name belongs to, by its last extension, ignoring case.
 *
 * @param name (string): the file name.
 * @return (LanguageSpec | null): the language entry, or null when no language claims the extension.
 */
export function languageFor(name: string): LanguageSpec | null {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? (BY_EXTENSION.get(name.slice(dot).toLowerCase()) ?? null) : null;
}

/**
 * The declaration, call, and import tables of a language, following a shared "tables" entry.
 *
 * @param language (string): the language id.
 * @return (LanguageSpec): the language entry that holds its tables.
 */
export function tables(language: string): LanguageSpec {
  const entry = LANGUAGES.get(language)!;
  return entry.tables !== undefined ? LANGUAGES.get(entry.tables)! : entry;
}
