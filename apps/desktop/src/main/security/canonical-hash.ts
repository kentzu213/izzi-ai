/**
 * Main-process SHA-256 hashing over RFC 8785 canonical JSON.
 *
 * Kept under `main/security/` so `shared/canonical-json.ts` stays free of
 * `node:crypto` imports and remains safe for renderer bundles.
 *
 * @module main/security/canonical-hash
 */
import { createHash } from 'node:crypto';
import { canonicalizeJson } from '../../shared/canonical-json';

/** Compute lowercase hex SHA-256 of the RFC 8785 canonical JSON encoding of `value`. */
export function sha256CanonicalJson(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
}
