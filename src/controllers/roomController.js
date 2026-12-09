const roomService = require('../services/roomService');
const { getIo } = require('../services/socketService');
const { createNotification } = require('../services/notificationService');
const coinWinStreaks = new Map(); // userId -> consecutive win count

const createRoom = async (req, res, next) => {
    try {
        const { expiry_type } = req.body;
        const room = await roomService.createRoom(req.user.id, expiry_type);
        res.status(201).json({ status: 'success', data: { room } });
    } catch (error) {
        next(error);
    }
};

const joinRoom = async (req, res, next) => {
    try {
        const { code } = req.body;
        if (!code) {
            const err = new Error('Room code is required.');
            err.status = 400;
            throw err;
        }
        const room = await roomService.joinRoom(req.user.id, code);

        // Note: Emitting to Socket.io here is optional, 
        // usually handled purely clientside via socket join

        res.status(200).json({ status: 'success', data: { room } });
    } catch (error) {
        next(error);
    }
};

const getActiveRoom = async (req, res, next) => {
    try {
        const room = await roomService.getActiveRoom(req.user.id);
        if (!room) {
            return res.status(200).json({ status: 'success', data: { room: null }, message: 'No active room found.' });
        }
        res.status(200).json({ status: 'success', data: { room } });
    } catch (error) {
        next(error);
    }
};

const coinFlip = async (req, res, next) => {
    try {
        const { reason, chosen_side } = req.body;
        
        if (!reason || typeof reason !== 'string' || reason.trim() === '') {
            return res.status(400).json({ status: 'error', message: 'Reason is required for the coin flip.' });
        }
        
        if (!chosen_side || !['HEADS', 'TAILS'].includes(chosen_side.toUpperCase())) {
            return res.status(400).json({ status: 'error', message: 'Chosen side must be HEADS or TAILS.' });
        }
        
        // Ensure user is in an active room
        const room = await roomService.getActiveRoom(req.user.id);
        if (!room) {
            return res.status(403).json({ status: 'error', message: 'You must be in an active room to flip a coin.' });
        }
        
        // Generate random result
        const isHeads = Math.random() < 0.5;
        const result = isHeads ? 'HEADS' : 'TAILS';
        
        // Determine winner
        const isWinner = (chosen_side.toUpperCase() === result);
        const partnerId = room.host_id === req.user.id ? room.partner_id : room.host_id;
        const winnerId = isWinner ? req.user.id : partnerId;
        
        const payload = {
            flipper_id: req.user.id,
            partner_id: partnerId,
            reason: reason.trim(),
            chosen_side: chosen_side.toUpperCase(),
            result,
            winner_id: winnerId,
            timestamp: new Date().toISOString()
        };
        
        // Emit to the room channel (using the room UUID channel)
        try {
            getIo().to(room.id).emit('coin_flip_result', payload);
        } catch (e) {
            console.error('[Socket] emit coin_flip_result failed:', e.message);
        }

        // Send v3.0 Coin Toss notifications: COIN_TOSS_INVITE, COIN_TOSS_WON, COIN_TOSS_LOST, COIN_TOSS_STREAK
        const loserId = winnerId === req.user.id ? partnerId : req.user.id;
        if (winnerId) {
            coinWinStreaks.set(winnerId, (coinWinStreaks.get(winnerId) || 0) + 1);
            if (loserId) coinWinStreaks.set(loserId, 0);
            const winStreak = coinWinStreaks.get(winnerId);

            if (partnerId) {
                createNotification(partnerId, 'COIN_TOSS_INVITE', null, null, {
                    room_id: room.id, reason: reason.trim(), chosen_side: chosen_side.toUpperCase(), result,
                }).catch(() => {});
            }
            createNotification(winnerId, 'COIN_TOSS_WON', null, null, {
                room_id: room.id, result, chosen_side: chosen_side.toUpperCase(),
            }).catch(() => {});
            if (loserId) {
                createNotification(loserId, 'COIN_TOSS_LOST', null, null, {
                    room_id: room.id, result, chosen_side: chosen_side.toUpperCase(),
                }).catch(() => {});
            }
            if (winStreak >= 3 && winStreak % 3 === 0) {
                createNotification(winnerId, 'COIN_TOSS_STREAK', null, null, {
                    room_id: room.id, streak: winStreak,
                }).catch(() => {});
            }
        }
        
        // No database storage required per user request
        res.status(200).json({ status: 'success', data: payload });
    } catch (error) {
        next(error);
    }
};

const leaveRoom = async (req, res, next) => {
    try {
        const { room_id } = req.body;
        if (!room_id) {
            return res.status(400).json({ status: 'error', message: 'room_id is required.' });
        }
        
        const result = await roomService.leaveRoom(req.user.id, room_id);
        
        // Notify via socket
        try {
            getIo().to(room_id).emit('room_left', { user_id: req.user.id, room_id });
        } catch (e) {
            console.error('[Socket] emit room_left failed:', e.message);
        }
        
        res.status(200).json({ status: 'success', data: result });
    } catch (error) {
        next(error);
    }
};

const getRoomHistory = async (req, res, next) => {
    try {
        const { room_id } = req.query;
        const history = await roomService.getRoomHistory(req.user.id, room_id);
        res.status(200).json({ status: 'success', data: history });
    } catch (error) {
        next(error);
    }
};

const extendRoomCtrl = async (req, res, next) => {
    try {
        const { room_id, days } = req.body;
        const result = await roomService.extendRoom(req.user.id, room_id, days);
        res.status(200).json({ status: 'success', data: result });
    } catch (error) { next(error); }
};

const invitePartnerCtrl = async (req, res, next) => {
    try {
        const { room_id, email } = req.body;
        const result = await roomService.invitePartner(req.user.id, room_id, email);
        res.status(200).json({ status: 'success', ...result });
    } catch (error) { next(error); }
};

module.exports = { createRoom, joinRoom, getActiveRoom, coinFlip, leaveRoom, getRoomHistory, extendRoomCtrl, invitePartnerCtrl };
