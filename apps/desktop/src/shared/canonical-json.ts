/**
 * Deterministic RFC 8785 (JSON Canonicalization Scheme — JCS) serializer.
 *
 * Pure and runtime-agnostic (safe for shared/renderer/main). Used to bind
 * approval receipts, workflow manifests, and tool-call digests to an exact
 * byte representation regardless of object key insertion order.
 *
 * Fail-closed:
 *  - Rejects non-finite numbers (`NaN`, `±Infinity`), `bigint`, functions,
 *    symbols, undefined array elements, and circular references.
 *  - Rejects non-plain objects (`Map`, `Set`, `RegExp`, typed arrays, custom
 *    class instances lacking `toJSON`) so distinct non-JSON types can never
 *    silently collapse to `{}` and collide on a digest.
 *
 * @module shared/canonical-json
 */

function compareUtf16CodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function isPlainObject(obj: object): boolean {
  const proto = Object.getPrototypeOf(obj);
  return proto === Object.prototype || proto === null;
}

function serializeCanonical(value: unknown, seen: Set<object>): string {
  if (value === null) return 'null';

  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Cannot canonicalize non-finite number: ${String(value)}`);
    }
    // RFC 8785 §3.2.2.3: -0 serializes as "0"; ECMAScript Number.prototype.toString matches JCS.
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol' || kind === 'bigint') {
    throw new TypeError(`Cannot canonicalize unsupported JSON value of type "${kind}"`);
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new TypeError('Cannot canonicalize circular structure');
  }

  // Respect standard toJSON() (e.g. Date) before checking plain-object shape.
  const maybeToJson = (obj as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson === 'function') {
    seen.add(obj);
    try {
      return serializeCanonical(maybeToJson.call(obj), seen);
    } finally {
      seen.delete(obj);
    }
  }

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        const elem = obj[i];
        if (elem === undefined) {
          throw new TypeError(`Cannot canonicalize undefined array element at index ${i}`);
        }
        parts.push(serializeCanonical(elem, seen));
      }
      return `[${parts.join(',')}]`;
    }

    if (!isPlainObject(obj)) {
      const ctorName = obj.constructor?.name ?? 'Object';
      throw new TypeError(`Cannot canonicalize non-plain object (${ctorName})`);
    }

    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareUtf16CodeUnits);
    const entries: string[] = [];
    for (const key of keys) {
      const prop = record[key];
      if (prop === undefined) continue;
      entries.push(`${JSON.stringify(key)}:${serializeCanonical(prop, seen)}`);
    }
    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Serialize a JSON-compatible value into an RFC 8785 canonical JSON string.
 * Throws `RangeError` on non-finite numbers and `TypeError` on unsupported,
 * non-plain, or circular values.
 */
export function canonicalizeJson(value: unknown): string {
  return serializeCanonical(value, new Set<object>());
}
