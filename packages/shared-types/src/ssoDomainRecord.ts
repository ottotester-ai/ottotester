/**
 * The DNS record that proves an organization owns the email domain of
 * its company sign-in, shared by the Single sign-on screen and the
 * server's sign-on settings.
 *
 * ## Why this is here
 *
 * The server's sign-on plugin checks a TXT record at a name it builds
 * itself: an underscore, a prefix, a dash and the connection's id, as
 * the first label, then the domain. The screen has to show that exact
 * name, or the admin publishes a record nobody looks at, which is what
 * happened while the screen made up a name of its own. The prefix is a
 * setting the server hands the plugin (`domainVerification.tokenPrefix`),
 * so it lives here once and both read it: the server passes it to the
 * plugin, and the screen builds the name from it. A server test runs the
 * plugin and checks it looks up the name built here.
 *
 * The prefix also keys the value the plugin is waiting for, so changing
 * it makes the plugin hand out a fresh value the next time the screen
 * asks. It never strands a published record silently: Check now fails
 * until the record matches the name and value the screen shows.
 */

/** The record name's prefix, passed to the sign-on plugin as
 * `domainVerification.tokenPrefix`. Our own, not the plugin's default
 * (`better-auth-token`): the name lands in every customer's DNS, so it
 * names the product rather than the library behind it, and moving to
 * another sign-on library never asks customers to republish records. */
export const SSO_DOMAIN_RECORD_PREFIX = 'ottotester-sso'

/** The record name without the domain: what a DNS provider that adds the
 * domain itself asks for. */
export function ssoDomainRecordLabel(providerId: string, prefix: string = SSO_DOMAIN_RECORD_PREFIX): string {
  return `_${prefix}-${providerId}`
}

/** The full record name the plugin looks up for `domain`. */
export function ssoDomainRecordName(
  providerId: string,
  domain: string,
  prefix: string = SSO_DOMAIN_RECORD_PREFIX,
): string {
  return `${ssoDomainRecordLabel(providerId, prefix)}.${domain}`
}
