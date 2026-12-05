import { Base, generic, list, on, Plain, pairs, parse, res, type Route, Stamped } from "./core";

export class Server {
  route!: Route;
}

export class Stamp extends Stamped(Base) {}

export class Kept extends Plain() {}

export function use(server: Server): number {
  on((c) => c.render());
  server.route("/", (c) => c.render());
  server.route((c) => c.render());
  generic(new Base(), (value) => value.ping());
  const { ctx, base } = parse();
  ctx.render();
  base.ping();
  const [first, second] = list();
  first.render();
  second.ping();
  new Stamp().stamp();
  new Kept().ping();
  return new Stamp().ping();
}

export function extra(): void {
  const { x, y } = res();
  y.render();
  const [head] = pairs();
  head.render();
}
