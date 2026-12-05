(class_definition body: (block
  (decorated_definition definition: (function_definition name: (identifier) @local.definition.field))))

[(module) (function_definition) (class_definition) (lambda)] @local.scope

(parameters (identifier) @local.definition)
(typed_parameter (identifier) @local.definition type: (type) @local.type)
(typed_default_parameter name: (identifier) @local.definition type: (type) @local.type)
(default_parameter name: (identifier) @local.definition value: (_) @local.value)
(assignment left: (identifier) @local.definition type: (type)? @local.type right: (_)? @local.value)
(assignment left: (identifier) @local.definition right: (await (_) @local.value))
(named_expression name: (identifier) @local.definition value: (_) @local.value)
((assignment left: (identifier) @local.definition right: (call function: [(identifier) (attribute)] @_cast
  arguments: (argument_list . [(identifier) (attribute) (string)] @local.type)))
  (#match? @_cast "^(typing[.])?cast$"))
(assignment left: (identifier) @local.definition right: (conditional_expression . (_) @local.value))
(assignment left: (identifier) @local.definition right: (conditional_expression (_) @local.value .))
(class_definition body: (block (expression_statement
  (assignment left: (identifier) @local.definition.field type: (type)? @local.type right: (_)? @local.value))))
((assignment left: (attribute object: (identifier) @_self attribute: (identifier) @local.definition.field)
  type: (type)? @local.type right: (_)? @local.value)
  (#any-of? @_self "self" "cls"))
((assignment left: (attribute object: (identifier) @_self attribute: (identifier) @local.definition.field)
  right: (conditional_expression . (_) @local.value))
  (#any-of? @_self "self" "cls"))
((assignment left: (attribute object: (identifier) @_self attribute: (identifier) @local.definition.field)
  right: (conditional_expression (_) @local.value .))
  (#any-of? @_self "self" "cls"))
(for_statement left: (identifier) @local.definition.loop right: (_) @local.value)
(assignment left: (identifier) @local.definition.loop right: (subscript value: (_) @local.value))
(as_pattern (_) @local.value alias: (as_pattern_target (identifier) @local.definition.enter))
((call function: (identifier) @_isinstance
  arguments: (argument_list . (identifier) @local.narrow . [(identifier) (attribute)] @local.type .)) @local.check
  (#eq? @_isinstance "isinstance"))
((if_statement condition: [(identifier) @_typing (attribute attribute: (identifier) @_typing)] consequence: (block) @local.typing)
  (#eq? @_typing "TYPE_CHECKING"))

(function_definition return_type: (type) @local.return) @local.owner
(function_definition parameters: (parameters) @local.params) @local.owner
(argument_list (lambda) @local.callback)
(assignment left: [(pattern_list) (tuple_pattern) (list_pattern)] @local.destructure right: (_) @local.value)
(assignment left: [(pattern_list) (tuple_pattern) (list_pattern)] @local.destructure right: (await (_) @local.value))
(return_statement (_) @local.result)
(class_definition superclasses: (argument_list [(identifier) (attribute)] @local.base))
(class_definition superclasses: (argument_list (subscript value: [(identifier) (attribute)] @local.base)))
(class_definition superclasses: (argument_list (call) @local.base))

(import_statement name: (dotted_name) @import.module)
(import_statement name: (aliased_import name: (dotted_name) @import.module alias: (identifier) @local.definition.import))
(import_from_statement module_name: (_) @import.module name: (dotted_name) @import.name)
(import_from_statement module_name: (_) @import.module
  name: (aliased_import name: (dotted_name) @import.name alias: (identifier) @local.definition.import))
(import_from_statement module_name: (_) @import.module (wildcard_import) @import.star)

((decorated_definition
  (decorator (call function: (attribute attribute: (identifier) @route.verb) arguments: (argument_list . (string) @route.path)))
  definition: (function_definition) @route.handler)
  (#any-of? @route.verb "get" "post" "put" "patch" "delete" "route"))
((decorator (call function: (attribute attribute: (identifier) @route.verb)
  arguments: (argument_list (keyword_argument name: (identifier) @_methods value: (_) @route.methods))))
  (#eq? @route.verb "route")
  (#eq? @_methods "methods"))
((call function: (attribute object: (identifier) @_client attribute: (identifier) @request.verb)
  arguments: (argument_list . (string) @request.url))
  (#any-of? @_client "requests" "httpx")
  (#any-of? @request.verb "get" "post" "put" "patch" "delete"))
