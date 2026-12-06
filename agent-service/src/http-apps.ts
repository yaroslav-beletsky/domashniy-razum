import express from 'express';
import { adminRouter } from './routes/admin.js';
import { dataRouter } from './routes/data.js';
import { facadeRouter } from './openclaw/model-facade.js';
import { redactSecrets } from './notify/max.js';

export function createApps() {
  const voice = express();
  const facade = express();
  const admin = express();
  for (const app of [voice, facade, admin]) app.use((_req, res, next) => {
    res.setHeader('X-Service', 'station-llm-agent');
    next();
  });
  voice.use('/v1/station-events', express.json({ limit: '64kb' }));
  voice.use(express.json({ limit: '4mb' }));
  voice.use(dataRouter);
  // Gateway calls station-llm-agent-prod:4100; Facade checks its own bearer.
  // Don't let Express synthesize an OPTIONS route for the private endpoint.
  facade.use((req, res, next) => {
    if (req.method === 'POST') next();
    else res.status(404).json({ error: { message: 'not found', type: 'not_found' } });
  });
  facade.post('/internal/openclaw/v1/chat/completions', express.json({ limit: '4mb' }));
  facade.use('/internal/openclaw', facadeRouter);
  admin.use('/admin', adminRouter);
  for (const app of [voice, facade, admin]) {
    app.use((_req, res) => {
      res.status(404).json({ error: { message: 'not found', type: 'not_found' } });
    });
    app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err?.type === 'entity.too.large') {
        res.status(413).json({ error: { message: 'request body too large', type: 'invalid_request_error' } });
        return;
      }
      console.error('[http]', redactSecrets(String(err)).slice(0, 1000));
      res.status(500).json({ error: { message: 'internal error', type: 'server_error' } });
    });
  }
  return { voice, facade, admin };
}
