// Proof certificates: tamper-evident ledgers of verification results.
//
// A certificate binds a set of verification obligations (kind, location,
// status, message) to the exact source bytes that produced them, plus the
// verifier-implementation version (VERIFY_CACHE_VERSION) and summary counts.
// Optionally HMAC-signed with a caller key (HATTELE_CERT_KEY) so a third
// party can detect tampering without re-running the verifier. This is an
// honest obligation-level certificate — it does not claim machine-code proof.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { VERIFY_CACHE_VERSION, type Obligation } from "./checker.ts";

export const CERT_FORMAT = "hattele-proof-certificate/1";

export interface CertificateObligation {
  kind: string;
  fn: string;
  line: number;
  column: number;
  status: string;
  message: string;
}

export interface Certificate {
  format: string;
  hatteleVersion: string;
  verifyCacheVersion: number;
  sourceHash: string;
  summary: { proved: number; failed: number; unknown: number; total: number };
  complete: boolean;
  obligations: CertificateObligation[];
  hmacSha256?: string;
}

export function sourceHashOf(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

export function canonicalJson(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map((x) => canonicalJson(x)).join(",") + "]";
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}

export function certificateObligations(obs: Obligation[]): CertificateObligation[] {
  const mapped = obs.map((o) => ({
    kind: o.kind,
    fn: o.fn,
    line: o.line,
    column: o.col,
    status: o.status,
    message: o.msg,
  }));
  mapped.sort((a, b) =>
    a.line - b.line || a.column - b.column ||
    (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
    (a.fn < b.fn ? -1 : a.fn > b.fn ? 1 : 0) ||
    (a.message < b.message ? -1 : a.message > b.message ? 1 : 0));
  return mapped;
}

function certPayload(cert: Omit<Certificate, "hmacSha256">): string {
  return canonicalJson({
    format: cert.format,
    hatteleVersion: cert.hatteleVersion,
    verifyCacheVersion: cert.verifyCacheVersion,
    sourceHash: cert.sourceHash,
    summary: cert.summary,
    complete: cert.complete,
    obligations: cert.obligations,
  });
}

export function buildCertificate(opts: {
  sourceHash: string;
  obligations: Obligation[];
  summary: Certificate["summary"];
  hatteleVersion: string;
  signKey?: string;
  /** false when the program did not compile: no obligations is not the same as proved. */
  compileOk?: boolean;
}): Certificate {
  const cert: Certificate = {
    format: CERT_FORMAT,
    hatteleVersion: opts.hatteleVersion,
    verifyCacheVersion: VERIFY_CACHE_VERSION,
    sourceHash: opts.sourceHash,
    summary: { ...opts.summary },
    complete: opts.compileOk !== false && opts.summary.failed === 0 && opts.summary.unknown === 0,
    obligations: certificateObligations(opts.obligations),
  };
  if (opts.signKey) {
    cert.hmacSha256 = createHmac("sha256", opts.signKey).update(certPayload(cert)).digest("hex");
  }
  return cert;
}

export function verifyCertificate(
  cert: any,
  expected: { sourceHash: string; obligations: Obligation[]; summary: Certificate["summary"]; compileOk?: boolean },
  signKey?: string,
): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  if (!cert || typeof cert !== "object") return { ok: false, problems: ["certificate is not an object"] };
  if (cert.format !== CERT_FORMAT) problems.push(`unsupported certificate format: ${String(cert.format)}`);
  if (cert.verifyCacheVersion !== VERIFY_CACHE_VERSION) problems.push(`certificate was issued by verifier version ${String(cert.verifyCacheVersion)}, current version is ${VERIFY_CACHE_VERSION} (re-run verification)`);
  if (cert.sourceHash !== expected.sourceHash) problems.push("source hash mismatch (certificate was issued for different source bytes)");
  const wantObs = certificateObligations(expected.obligations);
  if (canonicalJson(cert.obligations ?? []) !== canonicalJson(wantObs)) problems.push("obligation ledger mismatch (statuses or messages differ from a fresh verification)");
  if (canonicalJson(cert.summary ?? {}) !== canonicalJson(expected.summary)) problems.push("summary mismatch");
  const wantComplete = expected.compileOk !== false && expected.summary.failed === 0 && expected.summary.unknown === 0;
  if (cert.complete !== wantComplete) problems.push("completeness flag mismatch");
  if (cert.hmacSha256 !== undefined) {
    if (!signKey) {
      problems.push("certificate is HMAC-signed but no sign key was provided (set HATTELE_CERT_KEY)");
    } else {
      const { hmacSha256, ...rest } = cert;
      const mac = createHmac("sha256", signKey).update(certPayload(rest as Certificate)).digest("hex");
      const a = Buffer.from(String(mac), "utf8");
      const b = Buffer.from(String(hmacSha256), "utf8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) problems.push("HMAC signature mismatch (certificate was tampered with or key is wrong)");
    }
  }
  return { ok: problems.length === 0, problems };
}
