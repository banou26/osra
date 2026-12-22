/** CBOR (RFC 8949) for what osra puts on the wire: JSON's values and `undefined`, plus ArrayBuffers as raw bytes. */

// An item starts with its kind in 3 bits. The other 5 hold its number or length, or say how many bytes after them do.
const UINT = 0, NEGATIVE = 1, BYTES = 2, TEXT = 3, ARRAY = 4, MAP = 5, TAG = 6, SIMPLE = 7
/** The registered tag for a text that holds JSON. */
const JSON_TEXT = 262

/** Uses an object's `toJSON`, as `JSON.stringify` does. */
export const encodeCbor = (value: unknown): Uint8Array<ArrayBuffer> => {
  const utf8 = new TextEncoder()
  let bytes = new Uint8Array(512)
  let view = new DataView(bytes.buffer)
  let at = 0

  const reserve = (size: number) => {
    if (at + size <= bytes.length) return
    const grown = new Uint8Array(Math.max(bytes.length * 2, at + size))
    grown.set(bytes.subarray(0, at))
    bytes = grown
    view = new DataView(grown.buffer)
  }

  const writeHead = (kind: number, argument: number) => {
    reserve(9)
    const first = kind << 5
    if (argument < 24) bytes[at++] = first | argument
    else if (argument < 0x100) {
      bytes[at++] = first | 24
      bytes[at++] = argument
    } else if (argument < 0x10000) {
      bytes[at] = first | 25
      view.setUint16(at + 1, argument)
      at += 3
    } else if (argument < 0x100000000) {
      bytes[at] = first | 26
      view.setUint32(at + 1, argument)
      at += 5
    } else {
      bytes[at] = first | 27
      view.setBigUint64(at + 1, BigInt(argument))
      at += 9
    }
  }

  const writeBytes = (kind: number, data: Uint8Array) => {
    writeHead(kind, data.length)
    reserve(data.length)
    bytes.set(data, at)
    at += data.length
  }

  const writeText = (text: string): void => {
    // most strings are short names and ids, which a loop copies several times faster than TextEncoder
    if (text.length < 64) {
      // also what `writeHead` reserves, which would otherwise drop the text written ahead of it here
      reserve(text.length + 9)
      const start = at + (text.length < 24 ? 1 : 2)
      let i = 0
      for (; i < text.length; i++) {
        const code = text.charCodeAt(i)
        if (code > 0x7f) break
        bytes[start + i] = code
      }
      if (i === text.length) {
        writeHead(TEXT, i)
        at += i
        return
      }
    }
    if (text.isWellFormed()) return writeBytes(TEXT, utf8.encode(text))
    // UTF-8 cannot write half an emoji, which cutting a text in two leaves behind, and JSON can
    writeHead(TAG, JSON_TEXT)
    writeText(JSON.stringify(text))
  }

  const write = (given: unknown): void => {
    const item: unknown = typeof given === 'object' && given && 'toJSON' in given && typeof given.toJSON === 'function'
      ? given.toJSON()
      : given
    if (typeof item === 'string') writeText(item)
    else if (typeof item === 'number') {
      if (Number.isSafeInteger(item) && !Object.is(item, -0)) {
        if (item < 0) writeHead(NEGATIVE, -1 - item)
        else writeHead(UINT, item)
        return
      }
      reserve(9)
      bytes[at] = SIMPLE << 5 | 27
      view.setFloat64(at + 1, item)
      at += 9
    } else if (typeof item === 'boolean') writeHead(SIMPLE, item ? 21 : 20)
    else if (item === null) writeHead(SIMPLE, 22)
    else if (item === undefined) writeHead(SIMPLE, 23)
    else if (typeof item !== 'object') throw new TypeError(`osra: a ${typeof item} cannot be written as CBOR`)
    else if (item instanceof ArrayBuffer) writeBytes(BYTES, new Uint8Array(item))
    else if (item instanceof MessagePort) {
      throw new TypeError('osra: a MessagePort cannot be written as CBOR. The peer behind this relay has to expose with canTransfer: false')
    } else if (Array.isArray(item)) {
      writeHead(ARRAY, item.length)
      for (const element of item) write(element)
    } else {
      const entries = Object.entries(item)
      writeHead(MAP, entries.length)
      for (const [key, property] of entries) {
        writeText(key)
        write(property)
      }
    }
  }

  write(value)
  return bytes.slice(0, at)
}

/** Reads one item. Throws on input that ends early and on the parts of CBOR that `encodeCbor` never writes. */
export const decodeCbor = (input: ArrayBuffer | ArrayBufferView): unknown => {
  const given = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input)
  // Chromium's TextDecoder refuses shared memory
  const bytes = given.buffer instanceof ArrayBuffer ? given : given.slice()
  // it drops a byte order mark from the start of every text unless told not to
  const utf8 = new TextDecoder('utf-8', { ignoreBOM: true })
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  let at = 0

  const take = (length: number) => {
    if (length > bytes.length - at) throw new RangeError('osra: the CBOR message ends early')
    return bytes.subarray(at, at += length)
  }

  const read = (): unknown => {
    const first = view.getUint8(at++)
    const kind = first >> 5
    const info = first & 31
    if (kind === SIMPLE) {
      if (info === 20) return false
      if (info === 21) return true
      if (info === 22) return null
      if (info === 23) return undefined
      if (info === 27) {
        at += 8
        return view.getFloat64(at - 8)
      }
    } else if (info < 28) {
      let argument = info
      if (info === 24) argument = view.getUint8(at++)
      else if (info === 25) {
        argument = view.getUint16(at)
        at += 2
      } else if (info === 26) {
        argument = view.getUint32(at)
        at += 4
      } else if (info === 27) {
        argument = Number(view.getBigUint64(at))
        at += 8
      }
      if (kind === UINT) return argument
      if (kind === NEGATIVE) return -1 - argument
      // a copy, so that a buffer kept by the app does not keep the whole message
      if (kind === BYTES) return take(argument).slice().buffer
      if (kind === TEXT) return utf8.decode(take(argument))
      if (kind === ARRAY) {
        const items: unknown[] = []
        while (argument--) items.push(read())
        return items
      }
      if (kind === TAG && argument === JSON_TEXT) return JSON.parse(read() as string)
      if (kind === MAP) {
        const entries: [string, unknown][] = []
        while (argument--) entries.push([read() as string, read()])
        // not by assignment, which a `__proto__` key would turn into a change of prototype
        return Object.fromEntries(entries)
      }
    }
    throw new TypeError(`osra: unexpected CBOR item 0x${first.toString(16)}`)
  }

  return read()
}
