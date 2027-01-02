import type { BoxBase as BoxBaseType, RevivableContext } from './utils.js'

import { BoxBase } from './utils.js'

// Structured clone refuses both, so without these they would arrive as `{}`

export type BoxedUrl = BoxBaseType<'url'> & { href: string }

export const url = {
  type: 'url',
  objectsOnly: true,
  neverPlain: true,
  isType: (value: unknown): value is URL => value instanceof URL,
  box: (value: URL, _context: RevivableContext<any>): BoxedUrl => ({ ...BoxBase, type: 'url', href: value.href }),
  revive: (value: BoxedUrl, _context: RevivableContext<any>): URL => new URL(value.href),
} as const

export type BoxedUrlSearchParams = BoxBaseType<'urlSearchParams'> & { query: string }

export const urlSearchParams = {
  type: 'urlSearchParams',
  objectsOnly: true,
  neverPlain: true,
  isType: (value: unknown): value is URLSearchParams => value instanceof URLSearchParams,
  box: (value: URLSearchParams, _context: RevivableContext<any>): BoxedUrlSearchParams =>
    ({ ...BoxBase, type: 'urlSearchParams', query: value.toString() }),
  revive: (value: BoxedUrlSearchParams, _context: RevivableContext<any>): URLSearchParams => new URLSearchParams(value.query),
} as const
