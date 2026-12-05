class Base {
  request(): number {
    return 1;
  }
}

export interface Engine {
  start(): number;
}

export interface Ctor {
  new (): Thing;
  init(): void;
}

export interface Thing {
  size: number;
}

export const Thing: Ctor = makeCtor();

declare function makeCtor(): Ctor;

export { Base as AppBase };
