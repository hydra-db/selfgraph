import { AsyncLocalStorage } from "node:async_hooks";

export const activeStores = new AsyncLocalStorage<ReadonlyMap<object, { started: boolean }>>();
