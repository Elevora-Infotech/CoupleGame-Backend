const socketIo = require('socket.io');
const { verifyAccessToken } = require('../utils/jwt');
const { env } = require('../config/env');
const { supabase } = require('../db/supabase');
const { getNotificationRules } = require('./notificationRulesService');

let io;
const onlineUsers = new Set();          // userId set currently connected
const lastOnlineNotifAt = new Map();    // `${actorId}->${partnerId}` -> ts
const lastDisconnectAt = new Map();     // userId -> ts
const lastTypingNotifAt = new Map();    // `${senderId}->${receiverId}` -> ts
const sentEventNotifCache = new Set();  // `${type}:${sendId}` -> dedup socket signals

const notifyPresenceForUser = async (userId) => {
  try {
    const { data: activeRoom } = await supabase
      .from('rooms')
      .select('id, host_id, partner_id')
      .or(`host_id.eq.${userId},partner_id.eq.${userId}`)
      .eq('status', 'ACTIVE')
      .not('partner_id', 'is', null)
      .maybeSingle();

    if (!activeRoom) return;
    const partnerId = activeRoom.host_id === userId ? activeRoom.partner_id : activeRoom.host_id;
    if (!partnerId) return;

    const rules = await getNotificationRules();
    const cooldownMs = (rules.partner_online_cooldown_hours || 4) * 60 * 60 * 1000;
    const key = `${userId}->${partnerId}`;
    const lastSent = lastOnlineNotifAt.get(key) || 0;
    if (Date.now() - lastSent < cooldownMs) return;

    const { createNotification } = require('./notificationService');
    const partnerOnlineNow = onlineUsers.has(partnerId);
    const awayDurationMs = lastDisconnectAt.has(userId) ? Date.now() - lastDisconnectAt.get(userId) : 0;

    if (partnerOnlineNow) {
      // Spec v3.0: Prefer MUTUAL_ACTIVE when both are online at the same time
      lastOnlineNotifAt.set(key, Date.now());
      lastOnlineNotifAt.set(`${partnerId}->${userId}`, Date.now());
      await Promise.allSettled([
        createNotification(userId, 'MUTUAL_ACTIVE', null, null, { room_id: activeRoom.id }),
        createNotification(partnerId, 'MUTUAL_ACTIVE', null, null, { room_id: activeRoom.id }),
      ]);
    } else if (awayDurationMs >= 2 * 60 * 60 * 1000) {
      lastOnlineNotifAt.set(key, Date.now());
      await createNotification(partnerId, 'PARTNER_BACK_ONLINE', null, null, { room_id: activeRoom.id });
    } else {
      lastOnlineNotifAt.set(key, Date.now());
      await createNotification(partnerId, 'PARTNER_ONLINE', null, null, { room_id: activeRoom.id });
    }
  } catch (err) {
    console.warn('[SocketPresence] notifyPresenceForUser error:', err.message);
  }
};

const initSocket = (server) => {
    io = socketIo(server, {
        cors: {
            origin: env.CLIENT_URL === '*' ? '*' : env.CLIENT_URL,
            credentials: true
        }
    });

    // Authentication Middleware
    io.use((socket, next) => {
        try {
            // Expect token in handshake auth or header
            const token = socket.handshake.auth.token || socket.handshake.headers['authorization']?.split(' ')[1];
            if (!token) throw new Error('Authentication error');

            const decoded = verifyAccessToken(token);
            socket.user = decoded; // Attach user payload to socket
            next();
        } catch (err) {
            next(new Error('Authentication error'));
        }
    });

    io.on('connection', (socket) => {
        console.log(`🔌 User connected: ${socket.user.id} (Socket ID: ${socket.id})`);

        // ── Personal user channel ───────────────────────────────
        // Each user joins a room keyed by their own userId on connect.
        // Server uses this to push notifications directly to this user
        // even when they are NOT in a game room.
        socket.join(`user:${socket.user.id}`);
        onlineUsers.add(socket.user.id);
        console.log(`📬 User ${socket.user.id} joined personal channel user:${socket.user.id}`);
        notifyPresenceForUser(socket.user.id);

        let currentRoomCode = null;

        // Join a specific room channel
        socket.on('join_room', async (roomCode) => {
            console.log(`User ${socket.user.id} joining room ${roomCode}`);
            socket.join(roomCode);
            currentRoomCode = roomCode;

            try {
                // Fetch room from DB to also join the UUID channel
                const { data: room } = await supabase
                    .from('rooms')
                    .select('id')
                    .eq('code', roomCode)
                    .single();

                if (room) {
                    console.log(`User ${socket.user.id} also joining room UUID ${room.id}`);
                    socket.join(room.id);
                }
            } catch (err) {
                console.error('Failed to auto-join UUID channel:', err.message);
            }

            // Notify others in room that partner is ONLINE
            socket.to(roomCode).emit('partner_joined', {
                userId: socket.user.id,
                status: 'online'
            });
        });

        // Generic game event transmitter
        socket.on('game_event', (payload) => {
            // payload expects { roomCode: 'ELV...', eventType: 'SCORE_UPDATE', data: {} }
            const { roomCode, eventType, data } = payload;
            if (!roomCode) return;

            console.log(`Game Event [${eventType}] in room ${roomCode}`);
            socket.to(roomCode).emit('game_event', { eventType, data, senderId: socket.user.id });
        });

        // ── Card Send Events ──────────────────────────────────────
        // Client emits 'send_card' when they want to push a card to partner
        // This is a real-time notification path (HTTP API is the authoritative path)
        socket.on('send_card', (payload) => {
            // payload: { roomCode, send_id, card, message, receiver_id }
            const { roomCode, send_id, card, message, receiver_id } = payload;
            if (!roomCode || !send_id) return;

            console.log(`Card Send in room ${roomCode} by ${socket.user.id}`);
            socket.to(roomCode).emit('card_received', {
                send_id,
                sender_id:   socket.user.id,
                receiver_id,
                room_code:   roomCode,
                card,
                message:     message || null,
            });
        });

        // Client emits 'seen_card' when they open/view a received card
        socket.on('seen_card', (payload) => {
            const { roomCode, send_id, sender_id } = payload || {};
            if (!roomCode || !send_id) return;

            socket.to(roomCode).emit('card_seen', {
                send_id,
                receiver_id: socket.user.id,
            });

            if (sender_id && !sentEventNotifCache.has(`CARD_OPENED_BY_PARTNER:${send_id}`)) {
                sentEventNotifCache.add(`CARD_OPENED_BY_PARTNER:${send_id}`);
                const { createNotification } = require('./notificationService');
                createNotification(sender_id, 'CARD_OPENED_BY_PARTNER', null, null, {
                    send_id,
                    room_code: roomCode,
                }).catch(() => {});
            }
        });

        // Client emits 'typing_card' while actively choosing a card to send
        socket.on('typing_card', (payload) => {
            const { roomCode, receiver_id } = payload || {};
            if (!roomCode) return;
            socket.to(roomCode).emit('partner_typing_card', { sender_id: socket.user.id });

            if (receiver_id) {
                const tKey = `${socket.user.id}->${receiver_id}`;
                const lastT = lastTypingNotifAt.get(tKey) || 0;
                if (Date.now() - lastT >= 5 * 60 * 1000) {
                    lastTypingNotifAt.set(tKey, Date.now());
                    const { createNotification } = require('./notificationService');
                    createNotification(receiver_id, 'PARTNER_TYPING_CARD', null, null, {
                        room_code: roomCode,
                    }).catch(() => {});
                }
            }
        });

        // Client emits 'card_reaction' when partner reacts to a card
        socket.on('card_reaction', (payload) => {
            const { roomCode, send_id, sender_id, reaction } = payload || {};
            if (!roomCode || !send_id) return;
            socket.to(roomCode).emit('card_reaction', {
                send_id,
                reaction,
                reactor_id: socket.user.id,
            });
            if (sender_id) {
                const { createNotification } = require('./notificationService');
                createNotification(sender_id, 'PARTNER_REACTED', null, null, {
                    send_id,
                    room_code: roomCode,
                    reaction: reaction || null,
                }).catch(() => {});
            }
        });

        // Client emits 'card_near_complete' when partner is halfway through a dare
        socket.on('card_near_complete', (payload) => {
            const { roomCode, send_id, sender_id } = payload || {};
            if (!send_id || !sender_id) return;
            if (!sentEventNotifCache.has(`CARD_NEAR_COMPLETE:${send_id}`)) {
                sentEventNotifCache.add(`CARD_NEAR_COMPLETE:${send_id}`);
                const { createNotification } = require('./notificationService');
                createNotification(sender_id, 'CARD_NEAR_COMPLETE', null, null, {
                    send_id,
                    room_code: roomCode,
                }).catch(() => {});
            }
        });

        // Client emits 'abandon_dare' when a dare is abandoned
        socket.on('abandon_dare', (payload) => {
            const { roomCode, send_id, partner_id } = payload || {};
            if (!send_id || !partner_id) return;
            const { createNotification } = require('./notificationService');
            createNotification(partner_id, 'DARE_ABANDONED', null, null, {
                send_id,
                room_code: roomCode,
            }).catch(() => {});
        });

        socket.on('disconnect', () => {
            console.log(`🔌 User disconnected: ${socket.user.id}`);
            onlineUsers.delete(socket.user.id);
            lastDisconnectAt.set(socket.user.id, Date.now());
            if (currentRoomCode) {
                // Notify others in room that partner is OFFLINE
                io.to(currentRoomCode).emit('partner_offline', {
                    userId: socket.user.id,
                    status: 'offline'
                });
            }
        });
    });
};

const getIo = () => {
    if (!io) {
        throw new Error('Socket.io not initialized!');
    }
    return io;
};

/**
 * emitToUser(userId, event, data)
 * Push a real-time event directly to a specific user's personal socket channel.
 * Safe to call even if the user is offline (message is simply dropped).
 *
 * @param {string} userId  - Target user UUID
 * @param {string} event   - Socket event name (e.g. 'new_notification')
 * @param {any}    data    - Payload to send
 */
const emitToUser = (userId, event, data) => {
    try {
        const ioInstance = getIo();
        ioInstance.to(`user:${userId}`).emit(event, data);
    } catch {
        // Socket not initialized yet or user offline — silently ignore
    }
};

module.exports = { initSocket, getIo, emitToUser };
