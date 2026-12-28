export interface Recipient {
  name: string;
  email: string;
}

/** Split an address list on commas, ignoring commas inside quotes or <...>. */
function splitAddresses(header: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angled = false;
  for (let i = 0; i < header.length; i++) {
    const c = header[i];
    if (quoted && c === '\\') {
      current += c + (header[++i] ?? '');
      continue;
    }
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === '<') angled = true;
    else if (!quoted && c === '>') angled = false;
    if (c === ',' && !quoted && !angled) {
      // No address yet: this comma belongs to an unquoted name, which is what
      // an encoded "Doe, Jane" looks like once decoded. Keep reading.
      if (current.includes('@') || !current.trim()) {
        parts.push(current);
        current = '';
        continue;
      }
    }
    current += c;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p.includes('@'));
}

export function parseRecipientHeader(header: string): Recipient[] {
  return splitAddresses(header).map((part) => {
    const m = part.match(/^(.*?)\s*<([^<>]+)>$/);
    const email = (m ? m[2] : part).trim();
    const name = m
      ? m[1].trim().replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1').trim()
      : '';
    return { name: name || email.split('@')[0], email };
  });
}
