[(class_declaration) (abstract_class_declaration) (interface_declaration)] @local.scope

(variable_declarator name: (identifier) @local.definition type: (type_annotation) @local.type)
(variable_declarator name: (identifier) @local.definition value: (as_expression (_) (_) @local.type .))
(required_parameter pattern: (identifier) @local.definition type: (type_annotation) @local.type)
(optional_parameter pattern: (identifier) @local.definition type: (type_annotation) @local.type)
(required_parameter (accessibility_modifier) pattern: (identifier) @local.definition.field type: (type_annotation) @local.type)
(public_field_definition
  name: [(property_identifier) (private_property_identifier)] @local.definition.field type: (type_annotation) @local.type)
(public_field_definition
  name: [(property_identifier) (private_property_identifier)] @local.definition.field value: (_) @local.value)

(function_declaration return_type: (type_annotation) @local.return) @local.owner
(type_alias_declaration value: (_) @local.return) @local.owner
(variable_declarator
  value: [(arrow_function return_type: (type_annotation) @local.return) (function_expression return_type: (type_annotation) @local.return)])
  @local.owner
(public_field_definition
  value: [(arrow_function return_type: (type_annotation) @local.return) (function_expression return_type: (type_annotation) @local.return)])
  @local.owner
(method_definition return_type: (type_annotation) @local.return) @local.owner
(function_signature return_type: (type_annotation) @local.return) @local.owner
(method_signature return_type: (type_annotation) @local.return) @local.owner
(abstract_method_signature return_type: (type_annotation) @local.return) @local.owner
(class_heritage (extends_clause value: (_) @local.base))
(class_heritage (implements_clause (_) @local.base))
(interface_declaration (extends_type_clause type: (_) @local.base))
