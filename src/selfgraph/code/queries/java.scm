[(program) (class_body) (interface_body) (method_declaration) (constructor_declaration) (block) (lambda_expression)] @local.scope

(formal_parameter type: (_) @local.type name: (identifier) @local.definition)
(local_variable_declaration type: (_) @local.type
  declarator: (variable_declarator name: (identifier) @local.definition value: (_)? @local.value))
(field_declaration type: (_) @local.type
  declarator: (variable_declarator name: (identifier) @local.definition.field value: (_)? @local.value))
(enhanced_for_statement type: (_) @local.type name: (identifier) @local.definition)
(resource type: (_) @local.type name: (identifier) @local.definition value: (_)? @local.value)
(instanceof_expression right: (_) @local.type name: (identifier) @local.definition)

(method_declaration type: (_) @local.return) @local.owner
(method_declaration parameters: (formal_parameters) @local.params) @local.owner
(constructor_declaration parameters: (formal_parameters) @local.params) @local.owner
(superclass [(scoped_type_identifier) (generic_type)] @local.base)
(type_list [(scoped_type_identifier) (generic_type)] @local.base)
(package_declaration [(scoped_identifier) (identifier)] @local.package)
(return_statement (_) @local.result)

(import_declaration (scoped_identifier scope: (_) @import.module name: (identifier) @import.name))
(import_declaration (scoped_identifier) @import.module @import.star (asterisk))

((method_declaration (modifiers (marker_annotation name: (identifier) @route.verb))) @route.handler
  (#any-of? @route.verb "GetMapping" "PostMapping" "PutMapping" "PatchMapping" "DeleteMapping" "RequestMapping"))
((method_declaration (modifiers (annotation name: (identifier) @route.verb
  arguments: (annotation_argument_list [(string_literal) (element_value_array_initializer)] @route.path)))) @route.handler
  (#any-of? @route.verb "GetMapping" "PostMapping" "PutMapping" "PatchMapping" "DeleteMapping" "RequestMapping"))
((method_declaration (modifiers (annotation name: (identifier) @route.verb
  arguments: (annotation_argument_list (element_value_pair key: (identifier) @_key value: [(string_literal) (element_value_array_initializer)] @route.path))))) @route.handler
  (#any-of? @route.verb "GetMapping" "PostMapping" "PutMapping" "PatchMapping" "DeleteMapping" "RequestMapping")
  (#any-of? @_key "value" "path"))
((method_declaration (modifiers (annotation name: (identifier) @route.verb
  arguments: (annotation_argument_list) @route.mapping))) @route.handler
  (#any-of? @route.verb "GetMapping" "PostMapping" "PutMapping" "PatchMapping" "DeleteMapping" "RequestMapping"))
((annotation name: (identifier) @route.verb
  arguments: (annotation_argument_list (element_value_pair key: (identifier) @_key value: (_) @route.methods)))
  (#eq? @route.verb "RequestMapping")
  (#eq? @_key "method"))
((class_declaration (modifiers (annotation name: (identifier) @_name
  arguments: (annotation_argument_list) @route.mapping))) @route.owner
  (#eq? @_name "RequestMapping"))
((class_declaration (modifiers (annotation name: (identifier) @_name
  arguments: (annotation_argument_list [(string_literal) (element_value_array_initializer)] @route.prefix)))) @route.owner
  (#eq? @_name "RequestMapping"))
((class_declaration (modifiers (annotation name: (identifier) @_name
  arguments: (annotation_argument_list (element_value_pair key: (identifier) @_key value: [(string_literal) (element_value_array_initializer)] @route.prefix))))) @route.owner
  (#eq? @_name "RequestMapping")
  (#any-of? @_key "value" "path"))
((method_invocation name: (identifier) @request.verb arguments: (argument_list . (string_literal) @request.url))
  (#any-of? @request.verb "getForObject" "getForEntity" "postForObject" "postForEntity" "postForLocation" "patchForObject"))
((method_invocation
  object: (method_invocation name: (identifier) @request.verb arguments: (argument_list))
  name: (identifier) @_uri
  arguments: (argument_list . (string_literal) @request.url))
  (#any-of? @request.verb "get" "post" "put" "patch" "delete")
  (#eq? @_uri "uri"))
