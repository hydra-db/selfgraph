[(compilation_unit) (template_body) (lambda_expression) (function_definition) (function_declaration) (block) (case_clause)] @local.scope

(binding name: (identifier) @local.definition)
(typed_pattern pattern: (identifier) @local.definition type: (_) @local.type)
(val_definition pattern: (identifier) @local.definition type: (_)? @local.type value: (_)? @local.value)
(val_definition pattern: (identifier) @local.definition value: (instance_expression (type_identifier) @local.type))
(var_definition pattern: (identifier) @local.definition type: (_)? @local.type value: (_)? @local.value)
(parameter name: (identifier) @local.definition type: (_) @local.type)
(class_parameter name: (identifier) @local.definition.field type: (_) @local.type)

(function_definition return_type: (_) @local.return) @local.owner
(extends_clause [(type_identifier) (generic_type) (stable_type_identifier)] @local.base)
(package_clause name: (package_identifier) @local.package)
(function_definition parameters: (parameters) @local.params) @local.owner
(function_declaration parameters: (parameters) @local.params) @local.owner
(import_declaration (identifier) .) @import.path
(import_declaration (namespace_wildcard) @import.star) @import.path
(import_declaration (namespace_selectors [(identifier) @import.name
  (arrow_renamed_identifier name: (_) @import.name alias: (identifier) @local.definition.import)
  (namespace_wildcard) @import.star])) @import.path
