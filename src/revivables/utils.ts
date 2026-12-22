import type { DefaultRevivableModules, RevivableModule } from './index.js'
import type {
  MessageEventTarget,
  MessageFields,
  Uuid,
} from '../types.js'
import type { Transport } from '../utils/transport.js'
import type { CanTransferTransport, IsJsonOnlyTransport } from '../utils/type-guards.js'

import { OSRA_BOX } from '../types.js'
import { isJsonOnlyTransport } from '../utils/type-guards.js'
import { base64ToBytes, bytesToBase64 } from '../utils/base64.js'

export type { UnderlyingType } from '../utils/type.js'

export const BoxBase = {
  [OSRA_BOX]: 'revivable',
} as const

export type BoxBase<T extends string = string> =
  & typeof BoxBase
  & { type: T }

export type RevivableContext<
  TModules extends readonly RevivableModule[] = DefaultRevivableModules
> = {
  transport: Transport
  remoteUuid: Uuid
  /** Typed as a broad dispatcher so revivables can post their own message
   *  variants without triggering contravariant function-parameter mismatches
   *  across modules. The shape is enforced structurally via `MessageFields`. */
  sendMessage: (message: MessageFields & Record<string, unknown>) => void
  revivableModules: TModules
  eventTarget: MessageEventTarget<TModules>
}

/** Extract the type a module's `isType` narrows to. Modules marked
 *  `capableOnly: true` (clonable, transferable) contribute `never` on JSON
 *  transports so users can't type values JSON would silently drop, and one
 *  also marked `needsTransfer: true` (transferable) contributes `never` on a
 *  transport with no transfer list. */
export type ExtractType<T, Ctx extends RevivableContext = RevivableContext> =
  T extends { capableOnly: true }
    ? IsJsonOnlyTransport<Ctx['transport']> extends true
      ? never
      : T extends { needsTransfer: true }
        ? CanTransferTransport<Ctx['transport']> extends false ? never : IsTypeOf<T>
        : IsTypeOf<T>
    : IsTypeOf<T>

type IsTypeOf<T> = T extends { isType: (value: unknown) => value is infer S } ? S : never

export type ExtractMessages<T> =
  T extends { Messages?: infer B }
    ? B extends { type: string }
      ? string extends B['type'] ? never : B
      : never
    : never

export type InferMessages<TModules extends readonly unknown[]> =
  ExtractMessages<TModules[number]>

export type InferRevivables<
  TModules extends readonly unknown[],
  Ctx extends RevivableContext = RevivableContext,
> =
  ExtractType<TModules[number], Ctx>

export const isRevivableBox = (value: unknown): value is BoxBase =>
  !!value
  && typeof value === 'object'
  && OSRA_BOX in value
  && value[OSRA_BOX] === 'revivable'

/** Wire shape for an ArrayBuffer: base64 on JSON, raw on clone and on `cborTransport`. */
export type BoxedBuffer<TCtx extends RevivableContext = RevivableContext> =
  TCtx['transport'] extends { rawBuffers: true } ? { arrayBuffer: ArrayBuffer }
  : IsJsonOnlyTransport<TCtx['transport']> extends true ? { base64Buffer: string }
  : IsJsonOnlyTransport<TCtx['transport']> extends false ? { arrayBuffer: ArrayBuffer }
  : { base64Buffer: string } | { arrayBuffer: ArrayBuffer }

export const boxBuffer = <TCtx extends RevivableContext>(
  buffer: ArrayBuffer,
  context: TCtx,
): BoxedBuffer<TCtx> => (
  !isJsonOnlyTransport(context.transport) ? { arrayBuffer: buffer }
  : !('rawBuffers' in context.transport) ? { base64Buffer: bytesToBase64(new Uint8Array(buffer)) }
  // the bytes are written later than this, so a copy, like base64: the app may reuse the buffer at once
  : { arrayBuffer: new Uint8Array(buffer).slice().buffer }
) as BoxedBuffer<TCtx>

export const reviveBuffer = (boxed: { arrayBuffer: ArrayBuffer } | { base64Buffer: string }): ArrayBuffer =>
  'arrayBuffer' in boxed
    ? boxed.arrayBuffer
    : base64ToBytes(boxed.base64Buffer).buffer
