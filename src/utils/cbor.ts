/**
 * Zero-dependency RFC 8949 CBOR encoder and decoder for osra binary wire transports.
 * Internal: kept out of the package root so osra's public API stays focused on RPC primitives.
 */

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

const MAX_DEPTH = 256
const SELF_DESCRIBED_CBOR_TAG = 55799
const TWO_POW_32 = 0x1_0000_0000
// Bit 21 of the high 32-bit word is bit 53 overall, matching Number.MAX_SAFE_INTEGER (2^53 - 1).
const MAX_SAFE_HI = 0x20_0000

const decodeFloat16 = (half: number): number => {
  const exp = (half & 0x7c00) >> 10
  const mant = half & 0x03ff
  let value: number
  if (exp === 0) value = mant * 2 ** -24
  else if (exp !== 31) value = (mant + 1024) * 2 ** (exp - 25)
  else value = mant === 0 ? Infinity : NaN
  return half & 0x8000 ? -value : value
}

const setSafeProperty = (target: Record<string, unknown>, key: string, value: unknown): void => {
  // Assignment to `__proto__` mutates Object.prototype link instead of defining an own property.
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
    return
  }
  target[key] = value
}

/** Encodes a plain-JSON + raw-binary value graph into a tight RFC 8949 CBOR byte array. */
export const encodeCbor = (value: unknown): Uint8Array<ArrayBuffer> => {
  // Per-call buffers keep re-entrant emit handlers from corrupting an in-flight encode.
  let buf = new Uint8Array(256)
  let view = new DataView(buf.buffer)
  let offset = 0
  const path = new WeakSet<object>()

  const ensure = (extra: number): void => {
    const needed = offset + extra
    if (needed <= buf.byteLength) return
    let nextSize = buf.byteLength * 2
    while (nextSize < needed) nextSize *= 2
    const next = new Uint8Array(nextSize)
    next.set(buf.subarray(0, offset))
    buf = next
    view = new DataView(buf.buffer)
  }

  const writeHead = (major: number, arg: number): void => {
    const mt = major << 5
    if (arg < 24) {
      ensure(1)
      buf[offset++] = mt | arg
    } else if (arg <= 0xff) {
      ensure(2)
      buf[offset++] = mt | 24
      buf[offset++] = arg
    } else if (arg <= 0xffff) {
      ensure(3)
      buf[offset++] = mt | 25
      view.setUint16(offset, arg)
      offset += 2
    } else if (arg <= 0xffff_ffff) {
      ensure(5)
      buf[offset++] = mt | 26
      view.setUint32(offset, arg)
      offset += 4
    } else {
      ensure(9)
      buf[offset++] = mt | 27
      const hi = Math.floor(arg / TWO_POW_32)
      const lo = arg >>> 0
      view.setUint32(offset, hi)
      view.setUint32(offset + 4, lo)
      offset += 8
    }
  }

  const writeString = (str: string): void => {
    if (str.length <= 64) {
      const headStart = offset
      const headLen = str.length < 24 ? 1 : 2
      ensure(headLen + str.length)
      let p = headStart + headLen
      let ascii = true
      for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i)
        if (code >= 0x80) { ascii = false; break }
        buf[p++] = code
      }
      if (ascii) {
        if (str.length < 24) buf[headStart] = (3 << 5) | str.length
        else { buf[headStart] = (3 << 5) | 24; buf[headStart + 1] = str.length }
        offset = p
        return
      }
    }
    const utf8 = textEncoder.encode(str)
    writeHead(3, utf8.byteLength)
    ensure(utf8.byteLength)
    buf.set(utf8, offset)
    offset += utf8.byteLength
  }

  const writeBytes = (bytes: Uint8Array): void => {
    writeHead(2, bytes.byteLength)
    ensure(bytes.byteLength)
    buf.set(bytes, offset)
    offset += bytes.byteLength
  }

  const writeValue = (current: unknown, depth: number): void => {
    if (current === false) { ensure(1); buf[offset++] = 0xf4; return }
    if (current === true) { ensure(1); buf[offset++] = 0xf5; return }
    if (current === null) { ensure(1); buf[offset++] = 0xf6; return }
    if (current === undefined) { ensure(1); buf[offset++] = 0xf7; return }

    if (typeof current === 'number') {
      if (Number.isInteger(current) && !Object.is(current, -0)) {
        if (current >= 0 && current <= Number.MAX_SAFE_INTEGER) {
          writeHead(0, current)
          return
        }
        if (current < 0 && current >= Number.MIN_SAFE_INTEGER) {
          writeHead(1, -1 - current)
          return
        }
      }
      ensure(9)
      buf[offset++] = 0xfb
      view.setFloat64(offset, current)
      offset += 8
      return
    }

    if (typeof current === 'string') { writeString(current); return }

    if (typeof current !== 'object') {
      throw new TypeError(`osra: cannot CBOR-encode unsupported type "${typeof current}"`)
    }

    if (current instanceof ArrayBuffer) { writeBytes(new Uint8Array(current)); return }
    if (current instanceof Uint8Array) { writeBytes(current); return }

    if (Array.isArray(current)) {
      if (depth >= MAX_DEPTH) throw new RangeError('osra: CBOR nesting exceeds maximum depth')
      if (path.has(current)) throw new TypeError('osra: cannot CBOR-encode a circular structure')
      path.add(current)
      try {
        writeHead(4, current.length)
        for (let i = 0; i < current.length; i++) writeValue(current[i], depth + 1)
      } finally {
        path.delete(current)
      }
      return
    }

    const proto = Object.getPrototypeOf(current)
    if (proto !== Object.prototype && proto !== null) {
      const name = (current as { constructor?: { name?: string } }).constructor?.name || 'object'
      throw new TypeError(`osra: cannot CBOR-encode non-plain object "${name}"`)
    }

    if (depth >= MAX_DEPTH) throw new RangeError('osra: CBOR nesting exceeds maximum depth')
    if (path.has(current)) throw new TypeError('osra: cannot CBOR-encode a circular structure')
    path.add(current)
    try {
      const entries = Object.entries(current)
      writeHead(5, entries.length)
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!
        writeString(entry[0])
        writeValue(entry[1], depth + 1)
      }
    } finally {
      path.delete(current)
    }
  }

  writeValue(value, 0)
  return offset === buf.byteLength ? buf : buf.slice(0, offset)
}

/** Decodes an RFC 8949 CBOR payload into JS values, returning standalone ArrayBuffers for byte strings. */
export const decodeCbor = (input: Uint8Array): unknown => {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError('osra: CBOR input must be a Uint8Array')
  }
  const len = input.byteLength
  const view = new DataView(input.buffer, input.byteOffset, len)
  let pos = 0

  const need = (bytes: number): void => {
    if (bytes > len - pos) throw new RangeError('osra: unexpected end of CBOR input')
  }

  const readArg = (ai: number): number | bigint => {
    if (ai < 24) return ai
    if (ai === 24) {
      need(1)
      return input[pos++]!
    }
    if (ai === 25) {
      need(2)
      const val = view.getUint16(pos)
      pos += 2
      return val
    }
    if (ai === 26) {
      need(4)
      const val = view.getUint32(pos)
      pos += 4
      return val
    }
    if (ai === 27) {
      need(8)
      const hi = view.getUint32(pos)
      const lo = view.getUint32(pos + 4)
      pos += 8
      return hi < MAX_SAFE_HI ? hi * TWO_POW_32 + lo : (BigInt(hi) << 32n) | BigInt(lo)
    }
    throw new RangeError(`osra: invalid CBOR additional info ${ai}`)
  }

  const readLength = (ai: number): number => {
    const raw = readArg(ai)
    if (typeof raw === 'bigint' || raw > len - pos) {
      throw new RangeError('osra: CBOR length exceeds remaining input')
    }
    return raw
  }

  const readByteString = (ai: number): ArrayBuffer => {
    if (ai !== 31) {
      const n = readLength(ai)
      // Copy out so holding a decoded ArrayBuffer never pins the entire pooled/outer frame slab.
      const out = input.slice(pos, pos + n)
      pos += n
      return out.buffer
    }
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      need(1)
      const b = input[pos++]!
      if (b === 0xff) break
      if ((b >> 5) !== 2) throw new TypeError('osra: mismatched chunk type in indefinite byte string')
      const cai = b & 0x1f
      if (cai === 31) throw new RangeError('osra: nested indefinite length byte string')
      const n = readLength(cai)
      chunks.push(input.subarray(pos, pos + n))
      pos += n
      total += n
    }
    const merged = new Uint8Array(total)
    let cursor = 0
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!
      merged.set(chunk, cursor)
      cursor += chunk.byteLength
    }
    return merged.buffer
  }

  const readTextString = (ai: number): string => {
    if (ai !== 31) {
      const n = readLength(ai)
      const text = textDecoder.decode(input.subarray(pos, pos + n))
      pos += n
      return text
    }
    let out = ''
    for (;;) {
      need(1)
      const b = input[pos++]!
      if (b === 0xff) break
      if ((b >> 5) !== 3) throw new TypeError('osra: mismatched chunk type in indefinite text string')
      const cai = b & 0x1f
      if (cai === 31) throw new RangeError('osra: nested indefinite length text string')
      const n = readLength(cai)
      out += textDecoder.decode(input.subarray(pos, pos + n))
      pos += n
    }
    return out
  }

  const readValue = (depth: number): unknown => {
    need(1)
    const initial = input[pos++]!
    const mt = initial >> 5
    const ai = initial & 0x1f

    switch (mt) {
      case 0: {
        if (ai === 31) throw new RangeError('osra: invalid indefinite integer')
        return readArg(ai)
      }
      case 1: {
        if (ai === 31) throw new RangeError('osra: invalid indefinite negative integer')
        const raw = readArg(ai)
        return typeof raw === 'bigint' ? -1n - raw : -1 - raw
      }
      case 2:
        return readByteString(ai)
      case 3:
        return readTextString(ai)
      case 4: {
        if (depth >= MAX_DEPTH) throw new RangeError('osra: CBOR nesting exceeds maximum depth')
        if (ai === 31) {
          const arr: unknown[] = []
          for (;;) {
            need(1)
            if (input[pos] === 0xff) { pos++; return arr }
            arr.push(readValue(depth + 1))
          }
        }
        const count = readLength(ai)
        const arr = new Array<unknown>(count)
        for (let i = 0; i < count; i++) arr[i] = readValue(depth + 1)
        return arr
      }
      case 5: {
        if (depth >= MAX_DEPTH) throw new RangeError('osra: CBOR nesting exceeds maximum depth')
        const obj: Record<string, unknown> = {}
        if (ai === 31) {
          for (;;) {
            need(1)
            if (input[pos] === 0xff) { pos++; return obj }
            const key = readValue(depth + 1)
            if (typeof key !== 'string') throw new TypeError('osra: CBOR map keys must be strings')
            const val = readValue(depth + 1)
            setSafeProperty(obj, key, val)
          }
        }
        const raw = readArg(ai)
        // Every entry needs >= 1 byte key + >= 1 byte value, bounding allocation before loop.
        if (typeof raw === 'bigint' || raw * 2 > len - pos) {
          throw new RangeError('osra: CBOR map length exceeds remaining input')
        }
        for (let i = 0; i < raw; i++) {
          const key = readValue(depth + 1)
          if (typeof key !== 'string') throw new TypeError('osra: CBOR map keys must be strings')
          const val = readValue(depth + 1)
          setSafeProperty(obj, key, val)
        }
        return obj
      }
      case 6: {
        if (ai === 31) throw new RangeError('osra: invalid indefinite tag')
        if (depth >= MAX_DEPTH) throw new RangeError('osra: CBOR nesting exceeds maximum depth')
        const tag = readArg(ai)
        if (tag === SELF_DESCRIBED_CBOR_TAG) return readValue(depth + 1)
        throw new TypeError(`osra: unsupported CBOR tag ${String(tag)}`)
      }
      case 7: {
        if (ai === 20) return false
        if (ai === 21) return true
        if (ai === 22) return null
        if (ai === 23) return undefined
        if (ai === 25) {
          need(2)
          const half = view.getUint16(pos)
          pos += 2
          return decodeFloat16(half)
        }
        if (ai === 26) {
          need(4)
          const val = view.getFloat32(pos)
          pos += 4
          return val
        }
        if (ai === 27) {
          need(8)
          const val = view.getFloat64(pos)
          pos += 8
          return val
        }
        if (ai === 31) throw new RangeError('osra: unexpected CBOR break byte')
        throw new TypeError(`osra: unsupported CBOR simple value ${ai}`)
      }
    }
    throw new RangeError(`osra: unknown CBOR major type ${mt}`)
  }

  const root = readValue(0)
  if (pos !== len) throw new RangeError('osra: trailing bytes in CBOR input')
  return root
}
