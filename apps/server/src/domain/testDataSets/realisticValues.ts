/**
 * Realistic sample values for a field, picked by its name.
 *
 * Domain layer and pure, so every producer of a Set's values reads the
 * same table: the Set a Create Tests run makes for a test
 * (`application/agents/testDataAutoCreate.ts`) and a Set made from a form
 * schema (`formSchemaImport.ts`). It lived in the application layer until
 * the form-schema importer needed it, and the domain can't import from
 * there.
 */

/** Field-name hint → realistic best-guess value. Substring match,
 * case-insensitive; first matching hint wins. The hints are
 * deliberately conservative — they cover the most common form-field
 * names operators see in the wild. Anything not matching falls
 * through to the script's observed literal or the field name itself.
 *
 * Why this list looks like it does:
 *   - Real human-sounding values, not "REPLACE_ME" or "TODO"
 *   - Locale-neutral US English defaults — fine for the v1 audience;
 *     a future slice could thread locale awareness through the prompt
 *   - Single example per slot — no need for variety, the operator
 *     can add more rows after the first one ships
 */
const BEST_GUESS_BY_FIELD_NAME_HINT: Array<{ hint: string; value: string }> = [
  // Identity
  { hint: 'first_name', value: 'Jane' },
  { hint: 'firstname', value: 'Jane' },
  { hint: 'first', value: 'Jane' },
  { hint: 'last_name', value: 'Doe' },
  { hint: 'lastname', value: 'Doe' },
  { hint: 'last', value: 'Doe' },
  { hint: 'middle', value: 'Alex' },
  { hint: 'full_name', value: 'Jane Doe' },
  { hint: 'fullname', value: 'Jane Doe' },
  { hint: 'name', value: 'Jane Doe' },
  // Contact
  { hint: 'email', value: 'jane.doe@example.com' },
  { hint: 'phone', value: '555-867-5309' },
  { hint: 'mobile', value: '555-867-5309' },
  // Address
  { hint: 'street', value: '123 Main St' },
  { hint: 'address1', value: '123 Main St' },
  { hint: 'address_1', value: '123 Main St' },
  { hint: 'address2', value: 'Apt 4B' },
  { hint: 'address_2', value: 'Apt 4B' },
  { hint: 'address', value: '123 Main St' },
  { hint: 'city', value: 'Seattle' },
  { hint: 'state', value: 'WA' },
  { hint: 'province', value: 'WA' },
  { hint: 'zip', value: '98101' },
  { hint: 'postal', value: '98101' },
  { hint: 'country', value: 'United States' },
  // Dates
  { hint: 'birth', value: '1990-04-12' },
  { hint: 'dob', value: '1990-04-12' },
  { hint: 'date', value: '2026-06-01' },
  // Identifiers
  { hint: 'ssn', value: '123-45-6789' },
  { hint: 'tax_id', value: '12-3456789' },
  { hint: 'ein', value: '12-3456789' },
  // Numeric
  { hint: 'amount', value: '100.00' },
  { hint: 'quantity', value: '1' },
  { hint: 'qty', value: '1' },
  { hint: 'count', value: '1' },
  { hint: 'age', value: '34' },
  // Search / freetext
  { hint: 'search', value: 'example' },
  { hint: 'keyword', value: 'example' },
  { hint: 'query', value: 'example' },
  { hint: 'description', value: 'Test entry created by OttoTester' },
  { hint: 'notes', value: 'Auto-created seed row' },
  { hint: 'comment', value: 'Auto-created seed row' },
  { hint: 'title', value: 'Sample Title' },
  // Credentials (a sign-in value is never a data field, but a field
  // planned with such a name gets a placeholder)
  { hint: 'username', value: 'janedoe' },
  { hint: 'password', value: 'ChangeMe!2026' },
]

/** The table's value for a field name, or undefined when no hint
 * matches. For a caller that has a better fallback than the name. */
export function realisticValueByName(fieldName: string): string | undefined {
  const lower = fieldName.toLowerCase()
  for (const { hint, value } of BEST_GUESS_BY_FIELD_NAME_HINT) {
    if (lower.includes(hint)) return value
  }
  return undefined
}

/** Pick a realistic best-guess value for a field. Tries (in order):
 *
 *   1. The observed literal from the generated script (the LLM
 *      ALREADY picked something grounded in the AUT — prefer it).
 *   2. The first matching hint by substring (case-insensitive) from
 *      BEST_GUESS_BY_FIELD_NAME_HINT.
 *   3. The field name itself as a last resort (operator sees a
 *      sensible label and can edit; better than empty string).
 *
 * Pure function. */
export function pickRealisticValue(
  fieldName: string,
  observedLiteral?: string,
): string {
  // 1. Observed literal wins — the LLM saw the AUT accept it.
  if (observedLiteral && observedLiteral.trim().length > 0) {
    return observedLiteral
  }
  // 2. Hint table — case-insensitive substring match.
  // 3. Fall back to the field name.
  return realisticValueByName(fieldName) ?? fieldName
}
