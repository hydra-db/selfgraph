import { AsyncLocalStorage } from "node:async_hooks";

export const activeStores = new AsyncLocalStorage<Map<object, { started: boolean }>>();
