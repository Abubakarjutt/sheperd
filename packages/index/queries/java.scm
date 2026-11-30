; Captures as in typescript.scm.

(class_declaration name: (identifier) @name) @def.class
(interface_declaration name: (identifier) @name) @def.interface
(annotation_type_declaration name: (identifier) @name) @def.interface
(enum_declaration name: (identifier) @name) @def.enum
(record_declaration name: (identifier) @name) @def.record
(method_declaration name: (identifier) @name) @def.method
(constructor_declaration name: (identifier) @name) @def.constructor

(method_invocation name: (identifier) @ref)
(object_creation_expression type: (type_identifier) @ref)

(import_declaration [(scoped_identifier) (identifier)] @import.source) @import
(import_declaration (scoped_identifier name: (identifier) @import.name) .)
(import_declaration (asterisk) @import.star)
