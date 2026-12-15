// SessionPilot for REAPER - Server Entry Point

require('dotenv').config({ quiet: true });
const express = require('express');
const http = require('http');
const path = require('path');

// Bridge selection - default to mock bridge for easy first-run.
// Set USE_REAL_BRIDGE=1 to use the real JSON queue bridge with REAPER.
const JsonQueueReaperBridge = require('./bridge/JsonQueueReaperBridge');
const MockReaperBridge = require('./bridge/MockReaperBridge');
const bridgeRoot = process.env.REAPER_BRIDGE_DIR
  ? path.resolve(process.env.REAPER_BRIDGE_DIR)
  : path.join(__dirname, '..', 'reaper_bridge');
const bridge = process.env.USE_REAL_BRIDGE === '1'
  ? new JsonQueueReaperBridge({
      commandDir: path.join(bridgeRoot, 'commands'),
      resultDir: path.join(bridgeRoot, 'results'),
      stateFile: path.join(bridgeRoot, 'state.json')
    })
  : new MockReaperBridge();

const app = express();
const server = http.createServer(app);

// Middleware
// Right host only, and no state changes from other sites (SessionPilot has no login).
const { createLocalGuard } = require('./middleware/localGuard');
const allowedHosts = (process.env.ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);
// A specific HOST address is also a name SessionPilot answers to; 0.0.0.0 is not.
const bindHost = process.env.HOST && !['0.0.0.0', '::'].includes(process.env.HOST) ? [process.env.HOST] : [];
app.use(createLocalGuard({ allowedHosts: [...bindHost, ...allowedHosts] }));
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// Routes
app.use(require('./routes/session')(bridge));
app.use(require('./routes/chat')(bridge));
app.use(require('./routes/actions')(bridge));

// WebSocket
const { broadcast } = require('./websocket')(server, bridge);

// Make broadcast available to routes for action notifications
app.set('wsBroadcast', broadcast);

// An unknown API path is a JSON 404, not the app's page.
app.all(['/api', '/api/*'], (req, res) => res.status(404).json({ ok: false, error: 'Not found' }));

// Fallback to index.html for SPA-like behavior
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// After every route, so that an address that can't be decoded ("/api/%E0%A4%A") gets it too.
// A body that is not valid JSON gets a JSON 400, not an HTML page with a stack trace.
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ ok: false, error: 'The request body is not valid JSON.' });
  }
  // Too large, bad encoding or charset, or anything else: a short JSON error,
  // never Express's HTML page with a stack trace.
  console.error('Request error:', err && err.message);
  const status = err && (err.status || err.statusCode);
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    ok: false,
    error: status === 413 ? 'The request body is too large.' : 'The request could not be read.'
  });
});

const PORT = process.env.PORT || 3000;
// Only this computer by default; set HOST=0.0.0.0 to allow other machines.
const HOST = process.env.HOST || '127.0.0.1';
const onListenError = (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Close the program using it, or set another port in .env (for example PORT=3001), then start SessionPilot again.`);
  } else {
    console.error(`SessionPilot could not start on ${HOST}:${PORT}: ${err && err.message}`);
  }
  process.exit(1);
};
server.once('error', onListenError);
server.listen(PORT, HOST, () => {
  server.off('error', onListenError);
  console.log(`SessionPilot for REAPER running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Bridge: ${bridge.constructor.name}`);
  if (bridge instanceof JsonQueueReaperBridge) {
    console.log(`Bridge directory: ${bridgeRoot}`);
  } else {
    console.log('Using mock bridge. Set USE_REAL_BRIDGE=1 to connect to REAPER.');
  }
});
