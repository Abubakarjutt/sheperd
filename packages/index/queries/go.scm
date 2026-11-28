; Captures as in typescript.scm; @receiver names a method's receiver type (its parent).

(function_declaration name: (identifier) @name) @def.function
(method_declaration
  receiver: (parameter_list
    (parameter_declaration
      type: [(type_identifier) @receiver
             (pointer_type (type_identifier) @receiver)
             (generic_type type: (type_identifier) @receiver)
             (pointer_type (generic_type type: (type_identifier) @receiver))]))
  name: (field_identifier) @name) @def.method
(type_spec name: (type_identifier) @name type: (struct_type)) @def.struct
(type_spec name: (type_identifier) @name type: (interface_type)) @def.interface
(type_spec name: (type_identifier) @name) @def.type
(type_alias name: (type_identifier) @name) @def.type
(const_spec name: (identifier) @name) @def.const

(call_expression function: (identifier) @ref)
(call_expression function: (selector_expression field: (field_identifier) @ref))

(import_spec path: (interpreted_string_literal (interpreted_string_literal_content) @import.source) @import.star) @import
