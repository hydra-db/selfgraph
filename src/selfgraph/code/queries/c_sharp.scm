[(compilation_unit) (declaration_list) (method_declaration) (constructor_declaration) (block) (lambda_expression)] @local.scope

(parameter type: (_) @local.type name: (identifier) @local.definition)
(variable_declaration type: (_) @local.type
  (variable_declarator name: (identifier) @local.definition
    [(object_creation_expression) (invocation_expression) (identifier) (member_access_expression)]? @local.value))
(field_declaration (variable_declaration type: (_) @local.type
  (variable_declarator name: (identifier) @local.definition.field)))

(property_declaration type: (_) @local.type name: (identifier) @local.definition.field)
(foreach_statement type: (_) @local.type left: (identifier) @local.definition)
(declaration_pattern type: (_) @local.type name: (identifier) @local.definition)

(method_declaration returns: (_) @local.return) @local.owner
(return_statement (_) @local.result)
(base_list [(identifier) (qualified_name) (generic_name)] @local.base)
(method_declaration parameters: (parameter_list) @local.params) @local.owner
(constructor_declaration parameters: (parameter_list) @local.params) @local.owner
(file_scoped_namespace_declaration name: (_) @local.package)
(using_directive !name [(qualified_name) (identifier)] @import.module @import.star)
(using_directive "global" !name [(qualified_name) (identifier)] @import.module @import.star @import.global)
(using_directive name: (identifier) @local.definition.import [(qualified_name) (identifier)] @import.module)
