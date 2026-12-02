// SessionPilot for REAPER - Server Entry Point

require('dotenv').config();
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

// A body that is not valid JSON gets a JSON 400, not an HTML page with a stack trace.
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ ok: false, error: 'The request body is not valid JSON.' });
  }
  return next(err);
});

// WebSocket
const { broadcast } = require('./websocket')(server, bridge);

// Make broadcast available to routes for action notifications
app.set('wsBroadcast', broadcast);

// Fallback to index.html for SPA-like behavior
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
// Only this computer by default; set HOST=0.0.0.0 to allow other machines.
const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => {
  console.log(`SessionPilot for REAPER running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Bridge: ${bridge.constructor.name}`);
  if (bridge instanceof JsonQueueReaperBridge) {
    console.log(`Bridge directory: ${bridgeRoot}`);
  } else {
    console.log('Using mock bridge. Set USE_REAL_BRIDGE=1 to connect to REAPER.');
  }
});
