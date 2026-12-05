[(translation_unit) (function_definition) (compound_statement) (field_declaration_list) (namespace_definition) (lambda_expression)] @local.scope

(parameter_declaration type: (_) @local.type
  declarator: [(identifier) @local.definition (pointer_declarator declarator: (identifier) @local.definition)
    (reference_declarator (identifier) @local.definition)])
(declaration type: (_) @local.type declarator: [(identifier) @local.definition
  (pointer_declarator declarator: (identifier) @local.definition) (reference_declarator (identifier) @local.definition)])
(declaration type: (_) @local.type declarator: (init_declarator declarator: [(identifier) @local.definition
  (pointer_declarator declarator: (identifier) @local.definition) (reference_declarator (identifier) @local.definition)]
  value: (_) @local.value))
(field_declaration type: (_) @local.type declarator: [(field_identifier) @local.definition.field
  (pointer_declarator declarator: (field_identifier) @local.definition.field)
  (pointer_declarator declarator: (pointer_declarator declarator: (field_identifier) @local.definition.field))
  (reference_declarator (field_identifier) @local.definition.field)])

(function_definition type: (_) @local.return) @local.owner
(return_statement (_) @local.result)
(base_class_clause [(type_identifier) (qualified_identifier)] @local.base)
(using_declaration) @local.using
