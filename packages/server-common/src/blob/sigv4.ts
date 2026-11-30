// AWS Signature Version 4 for S3-compatible stores (ADR 0308), with node:crypto only (no SDK dependency).
// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
// The signing key (4 chained HMACs) is cached per (secret, date, region, service): one HMAC per request
// for the string to sign plus one SHA-256 of the canonical request.

import { createHash, createHmac } from 'node:crypto';

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Temporary credentials (STS). */
  sessionToken?: string;
}

export interface SignInput {
  method: string;
  /** Canonical URI: already percent-encoded path (see encodePath). */
  path: string;
  /** Query parameters (raw, unencoded); sorted and encoded here. */
  query?: readonly (readonly [string, string])[];
  /** Headers to sign, lower-case names. `host` is required. */
  headers: Readonly<Record<string, string>>;
  /** Hex SHA-256 of the payload, or "UNSIGNED-PAYLOAD". */
  payloadHash: string;
  region: string;
  service?: string;
  creds: SigV4Credentials;
  /** "YYYYMMDDTHHMMSSZ" (tests pass a fixed time). */
  amzDate?: string;
}

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** RFC 3986 percent-encoding as SigV4 wants it (A-Z a-z 0-9 - _ . ~ unreserved). */
export function uriEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Encodes each path segment, keeping the slashes (S3 canonical URIs are not double-encoded). */
export function encodePath(path: string): string {
  return path.split('/').map(uriEncode).join('/');
}

export function amzDateOf(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

const keyCache = new Map<string, Buffer>();

function signingKey(secret: string, date: string, region: string, service: string): Buffer {
  const id = `${date}|${region}|${service}|${createHash('sha256').update(secret).digest('hex')}`;
  let k = keyCache.get(id);
  if (!k) {
    const kDate = createHmac('sha256', `AWS4${secret}`).update(date).digest();
    const kRegion = createHmac('sha256', kDate).update(region).digest();
    const kService = createHmac('sha256', kRegion).update(service).digest();
    k = createHmac('sha256', kService).update('aws4_request').digest();
    if (keyCache.size > 64) keyCache.clear();
    keyCache.set(id, k);
  }
  return k;
}

export interface Signed {
  /** Headers to send: the input headers plus x-amz-date, x-amz-content-sha256, (x-amz-security-token,) authorization. */
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
}

/** Signs a request (Authorization header). The input headers must include every header that is sent and signed. */
export function signV4(i: SignInput): Signed {
  const service = i.service ?? 's3';
  const amzDate = i.amzDate ?? amzDateOf(new Date());
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(i.headers)) headers[k.toLowerCase()] = v;
  headers['x-amz-date'] = amzDate;
  if (headers['x-amz-content-sha256'] === undefined) headers['x-amz-content-sha256'] = i.payloadHash;
  if (i.creds.sessionToken) headers['x-amz-security-token'] = i.creds.sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n].trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const query = (i.query ?? [])
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalRequest = [i.method, i.path, query, canonicalHeaders, signedHeaders, i.payloadHash].join('\n');
  const scope = `${date}/${i.region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  const signature = createHmac('sha256', signingKey(i.creds.secretAccessKey, date, i.region, service)).update(stringToSign).digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${i.creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers, canonicalRequest, stringToSign, signature };
}
