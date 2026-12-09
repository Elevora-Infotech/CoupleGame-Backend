'use strict';
const notifSvc = require('../services/notificationService');

// GET /api/v1/notifications?page=1&limit=20
const getNotifications = async (req, res, next) => {
  try {
    const page  = parseInt(req.query.page)  || 1;
    const limit = parseInt(req.query.limit) || 20;
    const result = await notifSvc.getNotifications(req.user.id, { page, limit });
    res.json({ status: 'success', data: result });
  } catch (e) { next(e); }
};

// GET /api/v1/notifications/unread-count
const getUnreadCount = async (req, res, next) => {
  try {
    const count = await notifSvc.getUnreadCount(req.user.id);
    res.json({ status: 'success', data: { unread_count: count } });
  } catch (e) { next(e); }
};

// PATCH /api/v1/notifications/:id/read
const markAsRead = async (req, res, next) => {
  try {
    const notif = await notifSvc.markAsRead(req.user.id, req.params.id);
    res.json({ status: 'success', message: 'Notification marked as read.', data: { notification: notif } });
  } catch (e) { next(e); }
};

// PATCH /api/v1/notifications/read-all
const markAllAsRead = async (req, res, next) => {
  try {
    await notifSvc.markAllAsRead(req.user.id);
    res.json({ status: 'success', message: 'All notifications marked as read.' });
  } catch (e) { next(e); }
};

// DELETE /api/v1/notifications/:id
const deleteNotification = async (req, res, next) => {
  try {
    await notifSvc.deleteNotification(req.user.id, req.params.id);
    res.json({ status: 'success', message: 'Notification deleted.' });
  } catch (e) { next(e); }
};

// POST /api/v1/notifications/register-push-token
const registerPushToken = async (req, res, next) => {
  try {
    const { pushToken, fcmToken, platform, timezone } = req.body || {};
    if (!pushToken && !fcmToken && !timezone) {
      return res.status(400).json({ status: 'error', message: 'pushToken, fcmToken, or timezone is required' });
    }
    await notifSvc.savePushToken(req.user.id, { pushToken, fcmToken, platform, timezone });
    res.json({ status: 'success', message: 'Push token registered successfully.' });
  } catch (e) { next(e); }
};


const unregisterPushToken = async (req, res, next) => {
  try {
    const { pushToken, fcmToken } = req.body || {};
    if (!pushToken && !fcmToken) {
      return res.status(400).json({ status: 'fail', message: 'pushToken or fcmToken is required' });
    }

    await notifSvc.removePushToken(req.user.id, pushToken, fcmToken);
    res.status(200).json({ status: 'success', message: 'Push token unregistered' });
  } catch (error) {
    next(error);
  }
};

const sendTestNotification = async (req, res, next) => {
  try {
    const { title = 'SoulShuffle Alert 💖', body = 'Your notifications are working perfectly!' } = req.body || {};
    const notif = await notifSvc.createNotification(
      req.user.id,
      'TEST_NOTIFICATION',
      title,
      body,
      { test: true, timestamp: new Date().toISOString() },
      { awaitPush: true }
    );
    res.status(200).json({ status: 'success', message: 'Test notification processed', data: notif });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  unregisterPushToken,
  getNotifications,
  getUnreadCount,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  registerPushToken,
  sendTestNotification,
};
