import { type Router, type Shape, Square } from "./shapes";

export function guarded(item: Shape | null): number {
  if (item instanceof Square && item) item.side();
  item?.side();
  item?.area();
  if (!(item instanceof Square)) {
    return 0;
  }
  return item.side();
}

export function nested(item: unknown, other: Shape): unknown {
  if (item instanceof Square) {
    item = other;
    item.side();
    return () => (other instanceof Square ? other.side() : 0);
  }
  return item;
}

export function route(router: Router): number {
  return router.match("/");
}

export function looped(item: Shape, n: number): void {
  if (item instanceof Square) {
    while (n--) {
      item.side();
      item = new Shape();
    }
  }
}
