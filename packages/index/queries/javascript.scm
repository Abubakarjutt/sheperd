; JavaScript (incl. JSX). Captures: @def.<kind> (definition node) + @name; @ref (call
; or construction name); @import (statement) + @import.source, with @import.name /
; @import.default / @import.star anywhere inside it.

(function_declaration name: (identifier) @name) @def.function
(generator_function_declaration name: (identifier) @name) @def.function

(class_declaration name: (identifier) @name) @def.class
(method_definition name: (_) @name) @def.method
(lexical_declaration
  (variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression)])) @def.function
(variable_declaration
  (variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression)])) @def.function
(export_statement
  declaration: (lexical_declaration (variable_declarator name: (identifier) @name) @def.const))

((call_expression function: (identifier) @ref) (#not-eq? @ref "require"))
(call_expression function: (member_expression property: (property_identifier) @ref))
(new_expression constructor: (identifier) @ref)
(new_expression constructor: (member_expression property: (property_identifier) @ref))

(import_statement source: (string (string_fragment) @import.source)) @import
(export_statement source: (string (string_fragment) @import.source)) @import
(import_specifier name: (_) @import.name)
(export_specifier name: (_) @import.name)
(namespace_import) @import.star
(namespace_export) @import.star
(import_clause (identifier) @import.default)
(call_expression
  function: (identifier) @import.star (#eq? @import.star "require")
  arguments: (arguments . (string (string_fragment) @import.source))) @import
(call_expression
  function: (import)
  arguments: (arguments . (string (string_fragment) @import.source))) @import
