// IP literal validation for trusted client identity.
//
// Cloudflare's CF-Connecting-IP header is set by the edge for direct client traffic and cannot be
// forged by the client, but we still validate its shape so a malformed or injected value never
// becomes a rate-limit identity. This module must stay free of Node-only APIs (no `net`, no
// `node:*`) so it runs unchanged inside Cloudflare Workers.

const IPV4_OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])';
const IPV4_RE = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);
const HEX_GROUP = '[0-9a-fA-F]{1,4}';

// A well-formed IPv4 literal: four decimal octets 0-255 with no leading zeros (so "01" and "001"
// are rejected rather than misread as octal) and no sign or surrounding whitespace.
export function isIpv4Literal(value: string): boolean {
  return IPV4_RE.test(value);
}

// A well-formed IPv6 literal per RFC 4291, including "::" compression and an IPv4-mapped/compatible
// tail (e.g. "::ffff:192.0.2.1", "::192.0.2.1"). Rejects invalid group counts, invalid
// compression, invalid characters, ports, brackets, zone ids ("%eth0") and malformed embedded IPv4.
export function isIpv6Literal(value: string): boolean {
  // Only hex digits, colons and a single optional dot are allowed; zone ids, brackets, ports and
  // whitespace are rejected outright.
  if (!/^[0-9a-fA-F:.]+$/.test(value)) return false;
  if (!value.includes(':')) return false;

  // At most one "::" compression marker.
  const compressed = value.split('::');
  if (compressed.length > 2) return false;
  const head = compressed[0];
  const tail = compressed.length === 2 ? compressed[1] : null;

  const hexGroupRe = new RegExp(`^${HEX_GROUP}$`);

  // Count plain hex groups in a segment; no embedded IPv4 is allowed here. Returns -1 when invalid.
  const countHexGroups = (segment: string): number => {
    if (segment === '') return 0;
    const groups = segment.split(':');
    if (groups.some((group) => !hexGroupRe.test(group))) return -1;
    return groups.length;
  };

  // Count groups in a segment that may end in an IPv4 literal (which accounts for two 16-bit
  // groups). The IPv4 tail, when present, must be the final group. Returns -1 when invalid.
  const countTailGroups = (segment: string): number => {
    if (segment === '') return 0;
    const groups = segment.split(':');
    const last = groups[groups.length - 1];
    if (last.includes('.')) {
      if (!isIpv4Literal(last)) return -1;
      const hexGroups = groups.slice(0, -1);
      if (hexGroups.some((group) => !hexGroupRe.test(group))) return -1;
      return hexGroups.length + 2;
    }
    if (groups.some((group) => !hexGroupRe.test(group))) return -1;
    return groups.length;
  };

  if (tail === null) {
    // No compression: exactly eight groups are required (optionally ending in an IPv4 tail).
    return countTailGroups(head) === 8;
  }

  // With "::", the part before it must be pure hex (an embedded IPv4 may only end the address),
  // and at least one group is elided, so the total must be strictly below eight.
  const headCount = countHexGroups(head);
  if (headCount === -1) return false;
  const tailCount = countTailGroups(tail);
  if (tailCount === -1) return false;
  return headCount + tailCount < 8;
}

// Whether a trimmed string is a well-formed IPv4 or IPv6 literal.
export function isIpLiteral(value: string): boolean {
  if (!value) return false;
  return isIpv4Literal(value) || isIpv6Literal(value);
}
