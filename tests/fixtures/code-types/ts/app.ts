import { AppBase, type Engine, Thing } from "./base";

export class App extends AppBase {
  #engine: Engine = makeEngine();

  static create = (): App => new App();

  run(): number {
    return this.#engine.start();
  }
}

export class Box<T> {
  get(): T | undefined {
    return undefined;
  }
}

type Runner = Engine;

export const makeEngine = (): Engine => ({ start: () => 1 });

export function use(flag: boolean, runner: Runner): number {
  const app = new App();
  app.request();
  new App().request();
  new Box<number>().get();
  App.create().run();
  const engine = makeEngine();
  engine.start();
  const maybe = flag ? new App() : undefined;
  maybe?.run();
  let late: Engine;
  late = pick();
  late.start();
  Thing.init();
  new Thing();
  return runner.start();
}

declare function pick(): unknown;
