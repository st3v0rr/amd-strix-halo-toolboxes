import assert from 'node:assert/strict'
import { test } from 'node:test'

import { mediaConfigSchema, mediaStartSchema } from '../../server/src/config/schema.js'
import { mediaStartBody, mediaStartErrors, mediaStartForm } from '../src/pages/mediaStart.js'

const stored = (patch = {}) => mediaConfigSchema.parse({ dataDir: '/srv/media-data', ...patch })

test('the dialog opens on the stored settings: name, port and loopback', () => {
  const form = mediaStartForm(stored())
  assert.deepEqual(form, { name: 'media-api', port: '8000', exposed: false, apiKey: '' })
  assert.deepEqual(mediaStartErrors(form), {})
})

test('a service stored as reachable from the network opens that way', () => {
  const form = mediaStartForm(stored({ bindAddress: '0.0.0.0', autostart: true, port: 8101, name: 'bilder' }))
  assert.deepEqual(form, { name: 'bilder', port: '8101', exposed: true, apiKey: '' })
})

test('the start body carries only the few choices and can never request replacement or autostart', () => {
  const form = mediaStartForm(stored({ autostart: true }))
  const body = mediaStartBody(form, stored({ autostart: true }))
  assert.deepEqual(body, {
    role: 'media',
    name: 'media-api',
    port: 8000,
    bindAddress: '127.0.0.1',
    replace: false,
  })
  assert.equal('apiKey' in body, false, 'an empty key field sends no key')
  // …and it is exactly what the server's schema for this start takes.
  const { replace: _replace, ...choices } = body
  assert.deepEqual(mediaStartSchema.parse(body), choices)
  // Autostart is set on its own, like a profile's; a start cannot change it.
  assert.equal('autostart' in mediaStartSchema.parse({ ...body, autostart: true }), false)
})

test('"Im Netzwerk erreichbar" publishes on every interface, or keeps an address set through the API', () => {
  const exposed = { ...mediaStartForm(stored()), exposed: true }
  assert.equal(mediaStartBody(exposed, stored()).bindAddress, '0.0.0.0')
  assert.equal(mediaStartBody(exposed, stored({ bindAddress: '10.7.7.2' })).bindAddress, '10.7.7.2')
  const local = { ...mediaStartForm(stored({ bindAddress: '10.7.7.2' })), exposed: false }
  assert.equal(mediaStartBody(local, stored({ bindAddress: '10.7.7.2' })).bindAddress, '127.0.0.1')
})

test("a key of one's own goes along only when typed, and is checked like the service does", () => {
  const form = { ...mediaStartForm(stored()), apiKey: 'my-own-media-client-key-0123456789abcdef' }
  const body = mediaStartBody(form, stored())
  assert.equal(body.apiKey, form.apiKey)
  assert.equal(mediaStartErrors(form).apiKey, undefined)
  assert.match(mediaStartErrors({ ...form, apiKey: 'kurz' }).apiKey, /Mindestens/)
  assert.match(mediaStartErrors({ ...form, apiKey: 'mit leerzeichen 0123456789abcdef' }).apiKey, /Leerzeichen/)
})

test('the form says what is wrong before anything is sent', () => {
  const errors = mediaStartErrors({ name: 'bad name', port: '80', exposed: false })
  assert.deepEqual(Object.keys(errors).sort(), ['name', 'port'])
  assert.match(mediaStartErrors({ ...mediaStartForm(stored()), port: 'abc' }).port, /1024/)
})
