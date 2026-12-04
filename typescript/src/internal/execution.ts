import { AsyncLocalStorage } from "node:async_hooks";

import type { InsertWarning } from "../models.js";

export const activeWriteWarnings = new AsyncLocalStorage<InsertWarning[]>();

export const activeStores = new AsyncLocalStorage<Map<object, { started: boolean }>>();
