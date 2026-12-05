[(source_file) (class_body) (function_declaration) (lambda_literal)] @local.scope

(parameter (identifier) @local.definition [(user_type) (nullable_type)] @local.type)
(class_parameter (identifier) @local.definition.field [(user_type) (nullable_type)] @local.type)
(property_declaration (variable_declaration (identifier) @local.definition [(user_type) (nullable_type)]? @local.type)
  [(call_expression) (identifier) (navigation_expression)]? @local.value)
(class_body (property_declaration (variable_declaration (identifier) @local.definition.field
  [(user_type) (nullable_type)]? @local.type) [(call_expression) (identifier) (navigation_expression)]? @local.value))

(delegation_specifier [(user_type) @local.base (constructor_invocation (user_type) @local.base)])

(import (qualified_identifier) @import.module (identifier)? @local.definition.import)
(import (qualified_identifier) @import.module "*" @import.star)
(package_header (qualified_identifier) @local.package)
(function_declaration (function_value_parameters) @local.params) @local.owner
(class_declaration (primary_constructor (class_parameters) @local.params)) @local.owner
