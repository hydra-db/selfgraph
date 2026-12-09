import * as module from "node:module";

const name = process.env.SG_MISSING_PACKAGE;
const missing = () => Object.assign(new Error(`Cannot find package '${name}'`), { code: "ERR_MODULE_NOT_FOUND" });

if (module.registerHooks)
  module.registerHooks({
    resolve(specifier, context, next) {
      if (specifier === name) throw missing();
      return next(specifier, context);
    },
  });
else
  module.register(
    `data:text/javascript,export async function resolve(specifier, context, next) {
      if (specifier === ${JSON.stringify(name)})
        throw Object.assign(new Error("Cannot find package '${name}'"), { code: "ERR_MODULE_NOT_FOUND" });
      return next(specifier, context);
    }`,
  );
