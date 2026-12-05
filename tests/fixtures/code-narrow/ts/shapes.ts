export class Shape {
  area(): number {
    return 0;
  }
}

export class Square extends Shape {
  area(): number {
    return 1;
  }

  side(): number {
    return 1;
  }
}

export interface Matcher {
  match(path: string): number;
}

export function match(path: string): number {
  return path.length;
}

export class Router implements Matcher {
  match: typeof match = match;
}
