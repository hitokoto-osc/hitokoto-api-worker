import { Hono } from 'hono'
export const createApp = () =>
  new Hono().get('/ping', (c) => c.json({ status: 200, message: 'ok', data: {}, ts: Date.now() }))
