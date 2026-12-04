import type { Resolvers as BackgroundResolvers } from './background'
import type { TestAPI } from './types'

import { expect } from 'chai'

import { expose } from '../../src/index'
import { findWithKey } from '../browser/utils'
import { base } from './base-tests'

// A runtime.Port serializes with JSON in Chromium unless the manifest asks for structured clone and
// the browser knows how (Chrome 148 and later); Firefox always uses structured clone. osra finds out
// per connection, so these tests first ask the REAL port what it does to an ArrayBuffer, then check
// that osra settled on exactly that. The same file therefore holds on either kind of browser.

const connect = (prefix: string) => chrome.runtime.connect({ name: `${prefix}-${Date.now()}-${Math.random()}` })

const probe = () => {
  const buffer = new ArrayBuffer(1)
  new Uint8Array(buffer)[0] = 0xa5
  return buffer
}

/** What the port made of an ArrayBuffer, with osra out of the picture. */
const echoThroughARealPort = async (value: unknown): Promise<unknown> => {
  const port = connect('raw-echo')
  try {
    const echoed = new Promise<unknown>(resolve => port.onMessage.addListener(message => resolve(message)))
    port.postMessage(value)
    return await echoed
  } finally {
    port.disconnect()
  }
}

export const portSerialization = async (): Promise<'clone' | 'json'> => {
  const echoed = await echoThroughARealPort({ binaryProbe: probe() }) as { binaryProbe: unknown }
  return echoed.binaryProbe instanceof ArrayBuffer ? 'clone' : 'json'
}

// Asserts what the PLATFORM does before asserting what osra does with it. The probe rides every
// announce on a port, so a browser that started throwing on it would break every connection.
export const aRealPortTakesTheProbeWithoutThrowing = async () => {
  const port = connect('raw-echo')
  try {
    expect(() => port.postMessage({ binaryProbe: probe() })).to.not.throw()
  } finally {
    port.disconnect()
  }
  const { binaryProbe } = await echoThroughARealPort({ binaryProbe: probe() }) as { binaryProbe: unknown }
  if (binaryProbe instanceof ArrayBuffer) {
    expect(Array.from(new Uint8Array(binaryProbe)), 'structured clone keeps the byte').to.deep.equal([0xa5])
  } else {
    expect(binaryProbe, 'JSON turns an ArrayBuffer into an empty object').to.deep.equal({})
  }
}

type Local = Parameters<typeof expose>[1]['transport']

/** Connects to the background over a fresh port and records every message the port delivers. */
const connectAndRecord = async (prefix: string, transportFor: (port: chrome.runtime.Port) => Local) => {
  const port = connect(prefix)
  const received: unknown[] = []
  port.onMessage.addListener(message => { received.push(message) })
  const api = await expose<BackgroundResolvers>({}, { transport: transportFor(port) }) as unknown as TestAPI
  return { api, received, port }
}

const exercise = async (api: TestAPI) => {
  await base.echo(api)
  await base.createCallback(api)
  await base.callWithCallback(api)
  await base.getDate(api)
  await base.processBuffer(api)
  await base.getBuffer(api)
  await base.getStream(api)
  expect(await api.echo([undefined, NaN, Infinity]), 'values JSON cannot hold').to.deep.equal([undefined, NaN, Infinity])
}

const exerciseCloneValues = async (api: TestAPI) => {
  const regex = await api.echo(/osra-clone-(\d+)/gi as never) as unknown as RegExp
  expect(regex).to.be.instanceOf(RegExp)
  expect(regex.source).to.equal('osra-clone-(\\d+)')
  expect(regex.flags).to.equal('gi')

  const blob = await api.echo(new Blob(['hello-clone-port'], { type: 'text/plain' }) as never) as unknown as Blob
  expect(blob).to.be.instanceOf(Blob)
  expect(await blob.text()).to.equal('hello-clone-port')

  let caught: unknown
  try {
    await api.echo(new TransformStream() as never)
  } catch (error) {
    caught = error
  }
  expect(caught).to.be.instanceOf(TypeError)
}

const rawBuffers = (received: unknown) => findWithKey(received, 'arrayBuffer')
const base64Buffers = (received: unknown) => findWithKey(received, 'base64Buffer')

const expectRawBuffers = (received: unknown) => {
  expect(base64Buffers(received), 'no buffer is base64 encoded').to.have.length(0)
  expect(rawBuffers(received).length, 'buffers arrive as { arrayBuffer }').to.be.greaterThan(0)
  for (const box of rawBuffers(received)) expect(box.arrayBuffer).to.be.instanceOf(ArrayBuffer)
}

const expectBase64Buffers = (received: unknown) => {
  expect(rawBuffers(received), 'no buffer arrives raw').to.have.length(0)
  expect(base64Buffers(received).length, 'buffers arrive as { base64Buffer }').to.be.greaterThan(0)
}

export const bareSidesSettleOnWhatThePortCarries = async () => {
  const mode = await portSerialization()
  const { api, received, port } = await connectAndRecord('binary-bare', port => port)
  try {
    await exercise(api)
    if (mode === 'clone') {
      await exerciseCloneValues(api)
      expectRawBuffers(received)
    } else {
      expectBase64Buffers(received)
    }
  } finally {
    port.disconnect()
  }
}

export const anExplicitJsonSideKeepsABareSideOnBase64 = async () => {
  const { api, received, port } = await connectAndRecord('binary-json', port => port)
  try {
    await exercise(api)
    expectBase64Buffers(received)
  } finally {
    port.disconnect()
  }
}

export const aBareSideFollowsAnExplicitJsonSide = async () => {
  const { api, received, port } = await connectAndRecord('binary-bare', port => ({ isJson: true, emit: port, receive: port }))
  try {
    await exercise(api)
    expectBase64Buffers(received)
  } finally {
    port.disconnect()
  }
}

// `isJson: false` on a port is only right where the port uses structured clone, so there is nothing
// to check on a JSON port: this returns early there, and `portSerialization` says which one ran.
export const anExplicitBinarySideWorksOnAStructuredClonePort = async () => {
  if (await portSerialization() !== 'clone') return
  for (const prefix of ['binary-bare', 'binary-explicit']) {
    const { api, received, port } = await connectAndRecord(prefix, port => ({ isJson: false, emit: port, receive: port }))
    try {
      await exercise(api)
      await exerciseCloneValues(api)
      expectRawBuffers(received)
    } finally {
      port.disconnect()
    }
  }
}
