(assignment left: (identifier) @local.definition right: (_) @local.value)
(assignment left: (instance_variable) @local.definition.field right: (_) @local.value)
(class superclass: (superclass [(constant) (scope_resolution)] @local.base))
[(class) (module) (singleton_class)] @local.scope
((class body: (body_statement (call !receiver method: (identifier) @_mix
  arguments: (argument_list [(constant) (scope_resolution)] @local.mixin))))
  (#match? @_mix "^(include|extend|prepend)$"))
((module body: (body_statement (call !receiver method: (identifier) @_mix
  arguments: (argument_list [(constant) (scope_resolution)] @local.mixin))))
  (#match? @_mix "^(include|extend|prepend)$"))
