import { expect, test } from 'vitest'
import { createApp } from '../packages/http/index.ts'

test('ping without a bundle', async () => {
  expect((await createApp().request('/ping')).status).toBe(200)
})
