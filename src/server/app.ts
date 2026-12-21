import express from 'express';
import path from 'path';
import fs from 'fs';
import gameRoutes from './routes/gameRoutes';
import loadRoutes from './routes/loadRoutes';
import lobbyRoutes from './routes/lobbyRoutes';
import authRoutes from './routes/authRoutes';
import playerRoutes from './routes/playerRoutes';
import trackRoutes from './routes/trackRoutes';
import deckRoutes from './routes/deckRoutes';
import chatRoutes from './routes/chatRoutes';
import clientDiagRoutes from './routes/clientDiagRoutes';
import { mountLogViewers } from './routes/logRoutes';
import { 
  addRequestId, 
  errorHandler, 
  notFoundHandler 
} from './middleware/errorHandler';
import { requestLoggingMiddleware } from './middleware/requestLogger';
import { configureTrustProxy } from './middleware/authRateLimit';
import { compressResponses, mountStaticFiles, setIndexHtmlHeaders } from './middleware/staticFiles';

const app = express();
// Resolve req.ip through the platform proxy so per-IP rate limits key on the client
configureTrustProxy(app);

// Request ID middleware (must be first)
app.use(addRequestId);

// Compress text responses (API JSON, scripts) — before any route or static file
app.use(compressResponses());

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Request logging middleware (after body parsing)
app.use(requestLoggingMiddleware);

// Static files - built client files and public assets, with cache headers
mountStaticFiles(app, {
  clientDir: path.join(__dirname, '../../dist/client'),
  assetsDir: path.join(__dirname, '../../public/assets'),
});

// Test route to verify assets are accessible
app.get('/test-asset', async (req, res) => {
  const assetPath = path.join(__dirname, '../../public/assets/demand.webp');
  
  try {
    // Use async fs.access instead of synchronous existsSync
    await fs.promises.access(assetPath);
    res.sendFile(assetPath);
  } catch (error) {
    res.status(404).send('Asset not found');
  }
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/players', playerRoutes);
app.use('/api/tracks', trackRoutes);
app.use('/api/game', gameRoutes);
app.use('/api/deck', deckRoutes);
app.use('/api/loads', loadRoutes);
app.use('/api/lobby', lobbyRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/diag', clientDiagRoutes);
// Log/LLM viewers (no auth) — served only in development or with ENABLE_DEBUG_VIEWERS=true
mountLogViewers(app);

// Catch-all handler for client-side routing (only for non-API, non-static routes)
app.get('*', (req, res, next) => {
  // Skip if this is an API route
  if (req.path.startsWith('/api/')) {
    return next();
  }

  // Skip if this is an asset route
  if (req.path.startsWith('/assets/')) {
    return next();
  }

  // Skip if this is a static asset (has file extension like .js, .css, .svg, etc.)
  if (req.path.includes('.')) {
    return next();
  }

  // For all other routes, serve the React app
  setIndexHtmlHeaders(res);
  res.sendFile(path.join(__dirname, '../../dist/client/index.html'));
});

// 404 handler for unmatched routes
app.use(notFoundHandler);

// Global error handler (must be last)
app.use(errorHandler);

export default app; 