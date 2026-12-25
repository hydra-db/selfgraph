[(source_file) (function_item) (closure_expression) (block) (impl_item) (mod_item) (match_arm)
  (if_expression) (while_expression)] @local.scope

(parameter pattern: (identifier) @local.definition type: (_) @local.type)
(let_declaration pattern: (identifier) @local.definition type: (_)? @local.type value: (_)? @local.value)
(let_declaration pattern: (identifier) @local.definition value: (struct_expression name: (_) @local.type))
(let_declaration pattern: (identifier) @local.definition
  value: [(try_expression (_) @local.value) (await_expression (_) @local.value) (reference_expression value: (_) @local.value)])
(closure_parameters (identifier) @local.definition)
(let_condition pattern: (identifier) @local.definition)
(field_pattern name: (shorthand_field_identifier) @local.definition)
([(match_pattern (identifier) @local.definition) (tuple_struct_pattern (identifier) @local.definition)
  (tuple_pattern (identifier) @local.definition) (slice_pattern (identifier) @local.definition)
  (or_pattern (identifier) @local.definition) (ref_pattern (identifier) @local.definition)
  (reference_pattern (identifier) @local.definition) (mut_pattern (identifier) @local.definition)
  (field_pattern pattern: (identifier) @local.definition) (captured_pattern . (identifier) @local.definition)]
  (#match? @local.definition "^[a-z_]"))
(field_declaration name: (field_identifier) @local.definition.field type: (_) @local.type)
(for_expression pattern: (identifier) @local.definition.loop value: (_) @local.value)

([(impl_item type_parameters: (type_parameters (type_parameter name: (_) @local.bound bounds: (trait_bounds (_) @local.type))))
  (function_item type_parameters: (type_parameters (type_parameter name: (_) @local.bound bounds: (trait_bounds (_) @local.type))))
  (where_predicate left: (type_identifier) @local.bound bounds: (trait_bounds (_) @local.type))])
(type_parameter name: (_) @local.bound)

(function_item return_type: (_) @local.return) @local.owner
(function_signature_item return_type: (_) @local.return) @local.owner
(impl_item trait: (_) @local.base type: (_) @local.owner)
(trait_item bounds: (trait_bounds (_) @local.base))

(use_declaration argument: (identifier) @import.module)
(use_declaration argument: (scoped_identifier path: (_) @import.module name: (identifier) @import.name))
(use_declaration argument: (use_as_clause path: (scoped_identifier path: (_) @import.module name: (identifier) @import.name)
  alias: (identifier) @local.definition.import))
(use_declaration argument: (use_wildcard (_) @import.module @import.star))
(use_declaration argument: (use_list (identifier) @import.module))
(scoped_use_list path: (_) @import.module list: (use_list (identifier) @import.name))
(scoped_use_list path: (_) @import.module list: (use_list (self)))
(scoped_use_list path: (_) @import.module list: (use_list (use_as_clause path: (self) alias: (identifier) @local.definition.import)))
(scoped_use_list path: (_) @import.module
  list: (use_list (use_as_clause path: (identifier) @import.name alias: (identifier) @local.definition.import)))
(scoped_use_list path: (_) @import.module list: (use_list (use_wildcard . "*") @import.star))
(use_list (scoped_identifier path: (_) @import.module name: (identifier) @import.name))
(use_list (use_as_clause path: (scoped_identifier path: (_) @import.module name: (identifier) @import.name)
  alias: (identifier) @local.definition.import))
(use_list (use_wildcard (_) @import.module @import.star))
