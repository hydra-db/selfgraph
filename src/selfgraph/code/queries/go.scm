[(source_file) (function_declaration) (method_declaration) (func_literal) (block)] @local.scope

(parameter_declaration name: (identifier) @local.definition type: (_) @local.type)
(variadic_parameter_declaration name: (identifier) @local.definition type: (_) @local.elems)
(short_var_declaration left: (expression_list . (identifier) @local.definition)
  right: (expression_list . [(unary_expression operand: (_) @local.value) (_) @local.value]))
(var_spec name: (identifier) @local.definition type: (_) @local.type)
(var_spec name: (identifier) @local.definition value: (expression_list . (_) @local.value))
(short_var_declaration left: (expression_list . (identifier) @local.definition)
  right: (expression_list . [(composite_literal type: (_) @local.type)
    (unary_expression operand: (composite_literal type: (_) @local.type))
    (type_assertion_expression type: (_) @local.type)]))
(var_spec name: (identifier) @local.definition
  value: (expression_list . [(composite_literal type: (_) @local.type)
    (unary_expression operand: (composite_literal type: (_) @local.type))
    (type_assertion_expression type: (_) @local.type)]))
((short_var_declaration left: (expression_list . (identifier) @local.definition)
  right: (expression_list . (call_expression function: (identifier) @_new arguments: (argument_list . (_) @local.type .))))
  (#eq? @_new "new"))
((var_spec name: (identifier) @local.definition
  value: (expression_list . (call_expression function: (identifier) @_new arguments: (argument_list . (_) @local.type .))))
  (#eq? @_new "new"))
(field_declaration name: (field_identifier) @local.definition.field type: (_) @local.type)
(field_declaration !name type: [(type_identifier) @local.definition.field
  (generic_type type: (type_identifier) @local.definition.field)] @local.type)
(field_declaration !name type: (_) @local.base)
(interface_type (type_elem . (type_identifier) @local.base .))
(range_clause left: (expression_list (_) . (identifier) @local.definition.loop .) right: (_) @local.value)

(function_declaration
  result: [(parameter_list . (parameter_declaration type: (_) @local.return)) (_) @local.return]) @local.owner
(method_declaration
  result: [(parameter_list . (parameter_declaration type: (_) @local.return)) (_) @local.return]) @local.owner
(return_statement (expression_list . [(unary_expression operand: (_) @local.result) (_) @local.result]))

(import_spec name: (package_identifier)? @local.definition.import path: (_) @import.module)
(import_spec name: (dot) path: (_) @import.module @import.star)

((call_expression function: (selector_expression field: (field_identifier) @route.verb)
  arguments: (argument_list . [(interpreted_string_literal) (raw_string_literal)] @route.path . (_) @route.handler .))
  (#any-of? @route.verb "HandleFunc" "Handle"))
((call_expression
  function: (selector_expression
    operand: (call_expression function: (selector_expression field: (field_identifier) @route.verb))
    field: (field_identifier) @_methods)
  arguments: (argument_list) @route.methods)
  (#any-of? @route.verb "HandleFunc" "Handle")
  (#eq? @_methods "Methods"))
