export class Context {
  render(): number { return 1; }
}

export class Base {
  ping(): number { return 1; }
}
export type Handler<C = Context> = (c: C, next: () => void) => number;
export type H = Handler | ((c: Context) => number);
export interface Route {
  (handler: H): void;
  (path: string, handler: Handler): void;
}
export function on(handler: Handler): void {}
export function generic<T>(item: T, callback: (value: T) => number): void {}
export function parse(): { ctx: Context; base: Base } { return { ctx: new Context(), base: new Base() }; }
export function list(): [Context, Base] { return [new Context(), new Base()]; }

export function Stamped<T extends new (...args: any[]) => object>(Inner: T) {
  return class extends Inner {
    stamp(): number { return 1; }
  };
}
export function Plain(): typeof Base { return Base; }
export function res(): { x: Context; y: Base } | { x: Base; y: Context } { return { x: new Context(), y: new Base() }; }
export function pairs(): [Context, Base][] { return []; }
