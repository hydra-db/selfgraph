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

// Before Node 24 the resolve hooks above do not reach require.resolve, so CommonJS resolution refuses the package too.
const resolveFilename = module.Module._resolveFilename;
module.Module._resolveFilename = function (request, ...rest) {
  if (request === name) throw Object.assign(new Error(`Cannot find module '${name}'`), { code: "MODULE_NOT_FOUND" });
  return resolveFilename.call(this, request, ...rest);
};
