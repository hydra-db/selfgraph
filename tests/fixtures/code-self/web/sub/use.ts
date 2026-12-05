import { hello } from "..";
import { local } from ".";
import * as core from "../core";

export function go(): number {
  return hello() + local() + core.Ok().v;
}
