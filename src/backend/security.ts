const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TICKET_TTL_MS = 60_000;

interface TicketPayload {
  exp: number;
  nonce: string;
  ip: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('Invalid Base64URL value');
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  if (toBase64Url(Uint8Array.from(binary, (char) => char.charCodeAt(0))) !== value) throw new Error('Non-canonical Base64URL value');
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function createTicket(secret: Uint8Array, ip: string): Promise<{ ticket: string; expiresAt: number }> {
  const expiresAt = Date.now() + TICKET_TTL_MS;
  const payload: TicketPayload = { exp: expiresAt, nonce: crypto.randomUUID(), ip };
  const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey('raw', new Uint8Array(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(encodedPayload)));
  return { ticket: `${encodedPayload}.${toBase64Url(signature)}`, expiresAt };
}

export async function verifyTicket(secret: Uint8Array, ticket: string, ip: string): Promise<boolean> {
  const parts = ticket.split('.');
  if (parts.length !== 2 || parts[0].length > 1024 || parts[1].length > 128) return false;
  try {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const valid = await crypto.subtle.verify('HMAC', key, new Uint8Array(fromBase64Url(parts[1])), encoder.encode(parts[0]));
    if (!valid) return false;
    const payload = JSON.parse(decoder.decode(fromBase64Url(parts[0]))) as Partial<TicketPayload>;
    // 不做强一致的 IP 绑定校验（payload.ip === ip）：当站点被反代/CDN（如腾讯云
    // EdgeOne）套用时，Cloudflare 注入的 CF-Connecting-IP 是反代回源节点 IP，而
    // 非浏览器真实 IP；多节点回源会让 POST /api/session 与 GET /api/ssh 两次请求
    // 的 CF-Connecting-IP 不一致，导致 ticket 被误判失效，前端表现为概率性
    // "WebSocket 传输错误"。ticket 已有 HMAC-SHA256 签名 + 60s 短过期 + 一次性
    // 消费（nonce）三重保护，足以抵御重放，IP 绑定在此场景下冗余且误伤。
    // ip 参数与 payload.ip 保留以备审计。
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      && payload.exp >= Date.now() && payload.exp <= Date.now() + TICKET_TTL_MS + 5000
      && typeof payload.nonce === 'string'
      && /^[0-9a-f-]{36}$/i.test(payload.nonce);
  } catch {
    return false;
  }
}

function isIPv4(host: string): boolean {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)
    && host.split('.').every((part) => Number(part) <= 255 && (part === '0' || !part.startsWith('0')));
}

// 远端输出不可信。只接受完整公网 IP，不能让异常响应进入域名解析流程。
export function isPublicIpLiteral(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 45) return false;
  if (isIPv4(value)) return !isPrivateAddress(value);
  if (!/^[\da-f:]+$/i.test(value) || !value.includes(':')) return false;
  try {
    const address = new URL(`http://[${value}]`).hostname.slice(1, -1);
    return /^[23][0-9a-f]{3}:/.test(address) && !isPrivateAddress(address);
  } catch { return false; }
}

function normalizeIPv6(host: string): string {
  try {
    return new URL(`http://[${host}]`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return host.toLowerCase();
  }
}

export function isPrivateAddress(host: string): boolean {
  const value = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value.endsWith('.localhost') || value === '0.0.0.0'
    || value === 'metadata.google.internal' || value.endsWith('.internal')) return true;
  if (isIPv4(value)) {
    const [a, b, c] = value.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && c === 0)
      || (a === 192 && b === 0 && c === 2)
      || (a === 192 && b === 88 && c === 99)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }
  if (!value.includes(':')) return false;
  const groups = ipv6Groups(normalizeIPv6(value));
  // A colon host that is not a valid IPv6 literal fails closed instead of
  // being handed to the dialer as if it were a public address.
  if (!groups) return true;
  const [a, b, c, d, e, f] = groups;
  // Unspecified, loopback and the deprecated IPv4-compatible form ::a.b.c.d
  // all live in ::/96 and are never a public SSH target.
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0) return true;
  // IPv4-mapped ::ffff:a.b.c.d carries the real target in the last 32 bits.
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) {
    return isPrivateAddress(embeddedIPv4(groups, 6));
  }
  // IPv4-translated ::ffff:0:a.b.c.d is a translation form, not a host.
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0xffff && f === 0) return true;
  if ((a & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((a & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((a & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((a & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return true; // discard-only 100::/64
  if (a === 0x2001 && b === 0x0db8) return true; // documentation 2001:db8::/32
  if (a === 0x3fff && (b & 0xf000) === 0) return true; // documentation 3fff::/20
  if (a === 0x2001 && b === 0x0002 && c === 0) return true; // benchmarking 2001:2::/48
  if (a === 0x2001 && ((b & 0xfff0) === 0x0010 || (b & 0xfff0) === 0x0020)) return true; // ORCHID 2001:10::/28 and ORCHIDv2 2001:20::/28
  if (a === 0x5f00) return true; // SRv6 SIDs 5f00::/16
  if (a === 0x2001 && b === 0) return true; // Teredo 2001::/32 embeds a server and an XOR-obfuscated client IPv4
  if (a === 0x0064 && b === 0xff9b && c === 0x0001) return true; // local-use NAT64 64:ff9b:1::/48
  // Well-known NAT64 64:ff9b::/96 and 6to4 2002::/16 embed the IPv4 target;
  // only a private embedded address is refused, a public one stays usable.
  if (a === 0x0064 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) {
    return isPrivateAddress(embeddedIPv4(groups, 6));
  }
  if (a === 0x2002) return isPrivateAddress(embeddedIPv4(groups, 1));
  return false;
}

function ipv6Groups(ipv6: string): number[] | null {
  const halves = ipv6.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] => part === '' ? []
    : part.split(':').map((group) => /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN);
  const left = parse(halves[0]);
  const right = halves.length === 2 ? parse(halves[1]) : [];
  if ([...left, ...right].some((group) => Number.isNaN(group))) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function embeddedIPv4(groups: number[], index: number): string {
  return `${groups[index] >> 8}.${groups[index] & 0xff}.${groups[index + 1] >> 8}.${groups[index + 1] & 0xff}`;
}

// cloudflare:sockets connect() joins hostname and port into a single
// "host:port" authority string, so an IPv6 literal must be bracketed
// (RFC 3986) or the egress proxy cannot parse it and rejects the
// connection with "proxy request failed".
export function toSocketHostname(address: string): string {
  if (address.includes(':') && !address.startsWith('[')) return `[${address}]`;
  return address;
}

interface DnsAnswer { type: number; data: string }

async function resolveDnsType(host: string, type: 'A' | 'AAAA'): Promise<string[]> {
  const endpoint = 'https://cloudflare-dns.com/dns-query';
  const headers = { Accept: 'application/dns-json' };
  const response = await fetch(`${endpoint}?name=${encodeURIComponent(host)}&type=${type}`, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Unable to verify the target DNS records');
  const responseUrl = new URL(response.url);
  if (responseUrl.origin !== 'https://cloudflare-dns.com'
    || !responseUrl.pathname.startsWith('/dns-query')
    || !response.headers.get('Content-Type')?.toLowerCase().startsWith('application/dns-json')) {
    throw new Error('Unexpected DNS resolver response');
  }
  const result = await response.json<{ Status: number; Answer?: DnsAnswer[] }>();
  if (result.Status !== 0 && result.Status !== 3) throw new Error('Unable to verify the target DNS records');
  if ((result.Answer?.length ?? 0) > 64) throw new Error('Target DNS response has too many records');
  const addresses: string[] = [];
  for (const answer of result.Answer ?? []) {
    if (answer.type === 1 && isIPv4(answer.data)) addresses.push(answer.data);
    if (answer.type === 28 && answer.data.includes(':')) {
      const normalized = normalizeIPv6(answer.data);
      if (!normalized.includes('%') && normalized.includes(':')) addresses.push(normalized);
    }
  }
  return addresses;
}

export async function resolvePublicAddresses(host: string, mode: 'strict' | 'best-effort' = 'strict'): Promise<string[]> {
  if (host.includes(':') || isIPv4(host)) return [host];
  const types = ['A', 'AAAA'] as const;
  const results = await Promise.allSettled(types.map((type) => resolveDnsType(host, type)));
  const addresses: string[] = [];
  for (const result of results) {
    if (result.status === 'rejected') {
      if (mode === 'strict') throw result.reason;
      continue;
    }
    addresses.push(...result.value);
  }
  return addresses;
}

export async function assertPublicTarget(host: string): Promise<string[]> {
  if (isPrivateAddress(host)) throw new Error('Private and reserved SSH targets are disabled');
  const addresses = await resolvePublicAddresses(host);
  if (addresses.length === 0) throw new Error('SSH target did not resolve to an address');
  for (const address of addresses) if (isPrivateAddress(address)) throw new Error('Target DNS resolves to a private or reserved address');
  const unique = [...new Set(addresses.map((address) => address.toLowerCase()))];
  if (unique.length > 16) throw new Error('SSH target resolves to too many addresses');
  return unique;
}
