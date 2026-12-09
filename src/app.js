const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const { apiLimiter, authLimiter } = require('./middlewares/rateLimitMiddleware');

const { env } = require('./config/env');

const app = express();

// Trust reverse proxy (Nginx on AWS EC2) so real client IPs are used for rate limiting
app.set('trust proxy', 1);

// Middleware
app.use(helmet());
app.use(apiLimiter); // Apply global rate limit
app.use(cors({
  origin: env.CLIENT_URL === '*' ? '*' : env.CLIENT_URL,
  credentials: true
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan('dev'));

// Protected Auth Routes (Stricter limits)
app.use('/api/v1/auth', authLimiter);

// Health Check Route
app.get(['/health', '/api/v1/health'], (req, res) => {
  res.status(200).json({ status: 'success', message: 'API is running' });
});

const legalRoutes            = require('./routes/legalRoutes');
app.use('/', legalRoutes);

const authRoutes             = require('./routes/authRoutes');
const profileRoutes          = require('./routes/profileRoutes');
const questionnaireRoutes    = require('./routes/questionnaireRoutes');
const adminAuthRoutes        = require('./routes/adminAuthRoutes');
const adminRoutes            = require('./routes/adminRoutes');
const roomRoutes             = require('./routes/roomRoutes');
const cardRoutes             = require('./routes/cardRoutes');
const bundleAdminRoutes      = require('./routes/bundleAdminRoutes');
const storeRoutes            = require('./routes/storeRoutes');
const purchaseRoutes         = require('./routes/purchaseRoutes');
const deckRoutes             = require('./routes/deckRoutes');
const adminPurchaseRoutes    = require('./routes/adminPurchaseRoutes');
const adminMasterDeckRoutes  = require('./routes/adminMasterDeckRoutes');
const adminUserRoutes        = require('./routes/adminUserRoutes');
const adminGameRoutes        = require('./routes/adminGameRoutes');
const notificationRoutes     = require('./routes/notificationRoutes');
const adminNotificationRoutes = require('./routes/adminNotificationRoutes');
const telemetryRoutes        = require('./routes/telemetryRoutes');
const plansRoutes            = require('./routes/plansRoutes');
const adminAuditRoutes       = require('./routes/adminAuditRoutes');
const adminOperationsRoutes  = require('./routes/adminOperationsRoutes');
const adminRevenueRoutes     = require('./routes/adminRevenueRoutes');
const adminContentRoutes     = require('./routes/adminContentRoutes');
const adminIntelligenceRoutes = require('./routes/adminIntelligenceRoutes');
const adminSettingsRoutes     = require('./routes/adminSettingsRoutes');
const adminCouponRoutes       = require('./routes/adminCouponRoutes');

// Setup Routes
app.use('/api/v1/auth',            authRoutes);
app.use('/api/v1/profile',         profileRoutes);
app.use('/api/v1/questionnaire',   questionnaireRoutes);
app.use('/api/v1/rooms',           roomRoutes);
app.use('/api/v1/cards',           cardRoutes);
app.use('/api/v1/store/purchase',  purchaseRoutes);
app.use('/api/v1/store',           storeRoutes);
app.use('/api/v1/user/deck',       deckRoutes);
app.use('/api/v1/notifications',   notificationRoutes);
app.use('/api/v1/telemetry',       telemetryRoutes);
app.use('/api/v1/plans',           plansRoutes);

// Admin Routes (Isolated)
app.use('/api/v1/admin/auth',   adminAuthRoutes);
app.use('/api/v1/admin/users',  adminUserRoutes);
app.use('/api/v1/admin',        adminGameRoutes);
app.use('/api/v1/admin',        adminRoutes);
app.use('/api/v1/admin',        bundleAdminRoutes);
app.use('/api/v1/admin',        adminPurchaseRoutes);
app.use('/api/v1/admin',        adminMasterDeckRoutes);
app.use('/api/v1/admin',        adminNotificationRoutes);
app.use('/api/v1/admin/audit-logs', adminAuditRoutes);
app.use('/api/v1/admin/operations', adminOperationsRoutes);
app.use('/api/v1/admin/revenue',      adminRevenueRoutes);
app.use('/api/v1/admin/content',      adminContentRoutes);
app.use('/api/v1/admin/intelligence', adminIntelligenceRoutes);
app.use('/api/v1/admin/settings',     adminSettingsRoutes);
app.use('/api/v1/admin/coupons',      adminCouponRoutes);

// ── Scheduled Notification Runner (every 60 seconds) ──────────────
const { runScheduledNotifications, triggerAnniversaryNotifications } = require('./services/adminNotificationService');
const { startScheduledJobs } = require('./services/gameSchedulerService');
startScheduledJobs();
let lastAnnivRun = null;

setInterval(() => {
  runScheduledNotifications().catch(err =>
    console.error('[Scheduler] runScheduledNotifications error:', err.message)
  );

  // Auto trigger anniversaries at 10:00 AM server time every day
  const now = new Date();
  const dateStr = now.toDateString();
  if (now.getHours() === 10 && lastAnnivRun !== dateStr) {
    lastAnnivRun = dateStr;
    triggerAnniversaryNotifications(null).catch(err =>
      console.error('[Scheduler] triggerAnniversaryNotifications error:', err.message)
    );
  }
}, 60 * 1000); // every 60 seconds

// Global Error Handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(err.status || 500).json({
    status: 'error',
    message: err.message || 'Internal Server Error',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
  });
});

module.exports = app;
