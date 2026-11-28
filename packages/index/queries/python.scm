; Captures as in typescript.scm.

(function_definition name: (identifier) @name) @def.function
(decorated_definition definition: (function_definition name: (identifier) @name)) @def.function
(class_definition name: (identifier) @name) @def.class
(decorated_definition definition: (class_definition name: (identifier) @name)) @def.class

(call function: (identifier) @ref)
(call function: (attribute attribute: (identifier) @ref))

(import_statement name: (dotted_name) @import @import.source @import.star)
(import_statement name: (aliased_import name: (dotted_name) @import.source @import.star) @import)
(import_from_statement module_name: (_) @import.source) @import
(import_from_statement name: (dotted_name) @import.name)
(import_from_statement name: (aliased_import name: (dotted_name) @import.name))
(import_from_statement (wildcard_import) @import.star)
