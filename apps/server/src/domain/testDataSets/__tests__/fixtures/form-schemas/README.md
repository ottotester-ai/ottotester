# Real form schemas for the form-schema importer's tests

These are real grant forms from simpler.grants.gov, a work of the United States government and in the public domain in the United States.

- `key_contacts/json_schema.json`: the Key Contacts form, generated as a plain JSON Schema (draft 2020-12). It uses `allOf`, `$defs`, top-level `examples`, a list, and `if`/`then`.
- `project_narrative_attachment/json_schema.json`: the Project Narrative Attachment form. Its one field is a list of attachment ids (format `uuid`).
- `sf424-api.json`: the SF-424 form as its API returns it, with the schema under `json_schema` beside `form_id`, `form_name` and `form_version`, and a `ui_schema` and `rule_schema` that are not JSON Schemas.

- `sflll-api.json`: the SF-LLL lobbying disclosure form, shaped like `sf424-api.json`. Its `if`/`then` conditions open more required fields: report type `MaterialChange` opens three, and entity type `SubAwardee` opens one.

They are copied as published. Do not edit them: the tests exist to prove the importer reads real files.
