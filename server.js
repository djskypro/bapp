const express = require('express');
const multer = require('multer');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');
const supabase = (process.env.SUPABASE_URL && process.env.SUPABASE_KEY) ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY) : null;


function saveImageToFile(text, isImage) {
    if (!isImage || !text || !text.startsWith('data:image')) return text;
    try {
        const filename = 'img_' + Date.now() + '_' + Math.floor(Math.random()*1000) + '.jpg';
        const base64Data = text.replace(/^data:image\/\w+;base64,/, "");
        fs.writeFileSync(path.join(__dirname, 'media', filename), base64Data, 'base64');
        console.log("💾 Saved image file:", filename);
        return '/media/' + filename;
    } catch(e) { 
        console.error("❌ Failed to save image file:", e); 
        return text; // Fallback to base64
    }
}

const mediaDir = path.join(__dirname, 'media');
if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir);

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, mediaDir),
    filename: (req, file, cb) => {
        const isVideo = file.mimetype.startsWith('video');
        
        // Get the original extension from the uploaded file name
        const originalExt = file.originalname.split('.').pop().toLowerCase();
        const ext = '.' + originalExt; 
        
        const prefix = isVideo ? 'vid_' : 'img_';
        cb(null, prefix + Date.now() + ext);
    }
});
const upload = multer({ storage: storage, limits: { fileSize: 500 * 1024 * 1024 } });

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, maxPayload: 150 * 1024 * 1024 });

const DB_FILE = path.join(__dirname, 'offline_db.json');

const STATUSES_FILE = path.join(__dirname, 'statuses.json');
if (!fs.existsSync(STATUSES_FILE)) fs.writeFileSync(STATUSES_FILE, JSON.stringify([]));

const USERS_FILE = path.join(__dirname, 'users.json');

if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify({}));
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, JSON.stringify({}));

app.use('/media', express.static(path.join(__dirname, 'media')));

app.post('/upload', upload.single('image'), (req, res) => {
    try {
        console.log("📤 File uploaded:", req.file.filename);
        res.json({ url: '/media/' + req.file.filename });
    } catch(e) { 
        console.log("Upload error:", e);
        res.status(500).json({ error: 'Upload failed' }); 
    }
});

app.use(express.static(__dirname));

server.listen(process.env.PORT || 2222, () => {
    console.log('\n=============================================');
    console.log('BAPP running on port: ' + (process.env.PORT || 2222));
    console.log('=============================================\n');
});

const bappUsers = new Map();
const pendingOfflineSync = new Map();
const seenBappUsers = new Set();
let allUsers = JSON.parse(fs.readFileSync(USERS_FILE));

const stealthUsers = new Set();
const deferredStealthReceipts = new Map();

function broadcastOnlineUsers() {
    const onlineList = Array.from(bappUsers.keys()).filter(u => !stealthUsers.has(u));
    for (const client of bappUsers.values()) {
        if (client.readyState === 1) {
            client.send(JSON.stringify({ type: 'online_users', users: onlineList }));
        }
    }
}

function deferStealthReceipt(recipient, sender, type) {
    if (!deferredStealthReceipts.has(recipient)) deferredStealthReceipts.set(recipient, new Map());
    const senders = deferredStealthReceipts.get(recipient);
    if (!senders.has(sender)) senders.set(sender, { delivered: false, read: false });
    senders.get(sender)[type] = true;
}

function flushStealthReceiptsForSender(sender) {
    const senderWs = bappUsers.get(sender);
    if (!senderWs || senderWs.readyState !== 1) return;
    for (const [recipient, senders] of deferredStealthReceipts) {
        if (stealthUsers.has(recipient)) continue;
        const pending = senders.get(sender);
        if (!pending) continue;
        if (pending.delivered) senderWs.send(JSON.stringify({ type: 'delivered_receipt', to: recipient }));
        if (pending.read) senderWs.send(JSON.stringify({ type: 'read_receipt', from: recipient }));
        senders.delete(sender);
        if (!senders.size) deferredStealthReceipts.delete(recipient);
    }
}



function releaseStealthReceiptsForRecipient(recipient) {
    const senders = deferredStealthReceipts.get(recipient);
    if (!senders) return;
    for (const [sender, pending] of senders) {
        const senderWs = bappUsers.get(sender);
        if (!senderWs || senderWs.readyState !== 1) continue;
        if (pending.delivered) senderWs.send(JSON.stringify({ type: 'delivered_receipt', to: recipient }));
        if (pending.read) senderWs.send(JSON.stringify({ type: 'read_receipt', from: recipient }));
        senders.delete(sender);
    }
    if (!senders.size) deferredStealthReceipts.delete(recipient);
}

wss.on('connection', (ws) => {
    ws.on('message', async (message) => {
        const data = JSON.parse(message);
        if (data.type === 'send_friend_request') {
            console.log('FRIEND REQUEST RECEIVED:', ws.bappUsername, '->', data.username);
        }

        // --- FORCE TRIVIA ROUTING ---
        if (data.type === 'rps_game') {
            if (bappUsers.has(data.to)) {
                bappUsers.get(data.to).send(JSON.stringify(data));
            }
            return; 
        }
        
        if (data.type === 'trivia_game') {
            if (bappUsers.has(data.to)) {
                bappUsers.get(data.to).send(JSON.stringify(data));
            }
            return; // STOP processing. Do not let it become a chat message.
        }


        // --- TRIVIA ROUTING ---
        
        if (data.type === 'trivia_game') {
            if (bappUsers.has(data.to)) {
                // Send the exact data back to the other user
                bappUsers.get(data.to).send(JSON.stringify(data));
            }
            return; // Stop processing this message as a normal chat
        }

        // ----------------------


        


        


        
        if (data.type === 'story_comment') {
            const statusId = String(data.statusId || '');
            const text = String(data.text || '').trim().slice(0, 300);
            const username = ws.bappUsername;

            if (statusId && text && username) {
                let statuses = JSON.parse(fs.readFileSync(STATUSES_FILE));
                const status = statuses.find(s => s.id === statusId);

                if (status) {
                    if (!Array.isArray(status.comments)) status.comments = [];
                    const comment = {
                        id: Date.now().toString(),
                        username,
                        text,
                        timestamp: Date.now()
                    };
                    status.comments.push(comment);
                    fs.writeFileSync(STATUSES_FILE, JSON.stringify(statuses));

                    wss.clients.forEach(client => {
                        if (client.readyState === 1) {
                            client.send(JSON.stringify({
                                type: 'story_comment_added',
                                statusId,
                                comment
                            }));
                        }
                    });
                }
            }
        }

        if (data.type === 'get_statuses') {
            let statuses = [];
            try { statuses = JSON.parse(fs.readFileSync(STATUSES_FILE)); } catch(e) {}
            // Clean up statuses older than 24 hours
            const now = Date.now();
            statuses = statuses.filter(s => now - s.timestamp < 24 * 60 * 60 * 1000);
            fs.writeFileSync(STATUSES_FILE, JSON.stringify(statuses));
            ws.send(JSON.stringify({ type: 'statuses_list', statuses: statuses }));
        }

        if (data.type === 'add_status') {
            let statuses = JSON.parse(fs.readFileSync(STATUSES_FILE));
            const newStatus = {
                id: Date.now().toString(),
                username: data.username,
                text: data.text,
                media: data.media,
                views: [],
                timestamp: Date.now()
            };
            statuses.push(newStatus);
            fs.writeFileSync(STATUSES_FILE, JSON.stringify(statuses));
            
            // Broadcast to everyone (simulating a feed)
            wss.clients.forEach(client => {
                if (client.readyState === 1) {
                    client.send(JSON.stringify({ type: 'new_status', status: newStatus }));
                }
            });
        }

        
        if (data.type === 'edit_status') {
            let statuses = JSON.parse(fs.readFileSync(STATUSES_FILE));
            const status = statuses.find(s => s.id === data.statusId);

            if (status && ws.bappUsername === status.username) {
                status.text = String(data.text || '').slice(0, 300);
                fs.writeFileSync(STATUSES_FILE, JSON.stringify(statuses));

                wss.clients.forEach(client => {
                    if (client.readyState === 1) {
                        client.send(JSON.stringify({
                            type: 'status_updated',
                            status: status
                        }));
                    }
                });
            }
        }

        if (data.type === 'view_status') {
            let statuses = JSON.parse(fs.readFileSync(STATUSES_FILE));
            let status = statuses.find(s => s.id === data.statusId);
            if (status) {
                if (!status.views) status.views = []; // Fix for old statuses
                if (!status.views.includes(data.viewer)) {
                    status.views.push(data.viewer);
                    fs.writeFileSync(STATUSES_FILE, JSON.stringify(statuses));
                }
            }
        }

        if (data.type === 'register_user') {
            const uname = String(data.username || '').trim().toLowerCase();
            const prof = data.profile || { name: uname };
            if (uname) {
        const previousSocket = bappUsers.get(uname);
        if (previousSocket !== ws) {
            if (seenBappUsers.has(uname)) {
                console.log(`🔄 Back online: ${uname}`);
            } else {
                seenBappUsers.add(uname);
                console.log(`🟢 Connected: ${uname}`);
            }
        }

                bappUsers.set(uname, ws);
            ws.bappUsername = uname;
            if (data.stealthMode) stealthUsers.add(uname);
            else stealthUsers.delete(uname);
            broadcastOnlineUsers();
            flushStealthReceiptsForSender(uname);
        try {
            const db = fs.existsSync(DB_FILE)
                ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8') || '{}')
                : {};
            const batch = Array.isArray(db[uname]) ? db[uname].slice() : [];
            if (batch.length && ws.readyState === 1) {
                pendingOfflineSync.set(uname, { ws, messages: batch });
                ws.send(JSON.stringify({ type: 'offline_messages', messages: batch }));
                console.log(`📨 Sending ${batch.length} offline message(s) to ${uname}`);
            }
        } catch (e) {
            console.error('❌ Offline sync error:', e.message);
        }

                const users = fs.existsSync(USERS_FILE) ? JSON.parse(fs.readFileSync(USERS_FILE) || "{}") : {};
                users[uname] = prof;
                allUsers = users;
                try { fs.writeFileSync(USERS_FILE, JSON.stringify(users)); } catch (e) {}
                if (supabase) {
                    supabase.from('user').upsert({ username: uname, profile: prof }, { onConflict: 'username' }).then(({ error }) => {
                        if (error) console.error("❌ Supabase register_user:", error.message);
                    });
                }
            }
        }



        // --- BAPP FRIENDS AND NOTIFICATIONS ---
        if ([
          'get_social_data',
          'send_friend_request',
          'respond_friend_request',
          'accept_message_request',
          'delete_message_request',
          'mark_notifications_read'
        ].includes(data.type)) {
          const me = String(ws.bappUsername || '').trim().toLowerCase();

          const reply = (payload) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(payload));
            }
          };

          if (!me) {
            reply({ type: 'social_error', message: 'Please reconnect first.' });
            return;
          }

          if (!supabase) {
            reply({ type: 'social_error', message: 'Social features require the database.' });
            return;
          }

          try {
            if (data.type === 'get_social_data') {
              const [sent, received, notices, messageRequests] = await Promise.all([
                supabase.from('friend_requests').select('*')
                  .eq('sender_username', me).order('created_at', { ascending: false }),
                supabase.from('friend_requests').select('*')
                  .eq('receiver_username', me).order('created_at', { ascending: false }),
                supabase.from('notifications').select('*')
                  .eq('username', me).order('created_at', { ascending: false }).limit(100),
                supabase.from('message_requests').select('*')
                  .eq('receiver_username', me).eq('status', 'pending')
                  .order('created_at', { ascending: false })
              ]);

              if (sent.error || received.error || notices.error || messageRequests.error) {
                throw sent.error || received.error || notices.error || messageRequests.error;
              }

              const requests = [...(sent.data || []), ...(received.data || [])];
              const active = requests.filter(r =>
                !r.expires_at || new Date(r.expires_at).getTime() > Date.now()
              );

              const friends = [...new Set(active
                .filter(r => r.status === 'accepted')
                .map(r => r.sender_username === me ? r.receiver_username : r.sender_username)
              )];

              reply({
                type: 'social_data',
                friends,
                incoming: active.filter(r => r.receiver_username === me && r.status === 'pending'),
                outgoing: active.filter(r => r.sender_username === me && r.status === 'pending'),
                notifications: notices.data || [],
                messageRequests: messageRequests.data || []
              });
              return;
            }

            if (data.type === 'send_friend_request') {
              const target = String(data.username || '').trim().toLowerCase();

              if (!/^[a-z0-9_]{2,24}$/.test(target) || target === me) {
                reply({ type: 'friend_request_result', ok: false, message: 'Invalid username.' });
                return;
              }

              const { data: account, error: accountError } = await supabase
                .from('user').select('username').eq('username', target).maybeSingle();

              console.log('FRIEND ACCOUNT LOOKUP:', target, 'found:', !!account, 'error:', accountError?.message || 'none');
              if (accountError || !account) {
                reply({ type: 'friend_request_result', ok: false, message: 'User not found.' });
                return;
              }

              const [sent, received] = await Promise.all([
                supabase.from('friend_requests').select('*')
                  .eq('sender_username', me).eq('receiver_username', target),
                supabase.from('friend_requests').select('*')
                  .eq('sender_username', target).eq('receiver_username', me)
              ]);

              if (sent.error || received.error) throw sent.error || received.error;

              const all = [...(sent.data || []), ...(received.data || [])];
              const active = all.filter(r =>
                !r.expires_at || new Date(r.expires_at).getTime() > Date.now()
              );

              if (active.some(r => r.status === 'accepted')) {
                reply({ type: 'friend_request_result', ok: false, message: 'You are already friends.' });
                return;
              }

              if (active.some(r => r.status === 'pending')) {
                reply({
                  type: 'friend_request_result',
                  ok: false,
                  message: active.some(r => r.sender_username === target)
                    ? 'This person has already sent you a request.'
                    : 'Request already sent.'
                });
                return;
              }

              const { count, error: countError } = await supabase
                .from('friend_requests').select('id', { count: 'exact', head: true })
                .eq('sender_username', me).eq('status', 'pending')
                .gt('expires_at', new Date().toISOString());

              if (countError) throw countError;
              if ((count || 0) >= 20) {
                reply({ type: 'friend_request_result', ok: false, message: 'You can have up to 20 pending requests.' });
                return;
              }

              const { data: request, error: insertError } = await supabase
                .from('friend_requests')
                .insert({ sender_username: me, receiver_username: target })
                .select().single();

              console.log('FRIEND REQUEST INSERT:', request?.id || 'no ID', 'error:', insertError?.message || 'none');
              if (insertError) throw insertError;

              const { error: noticeError } = await supabase.from('notifications').insert({
                username: target,
                actor_username: me,
                type: 'friend_request',
                title: 'New friend request',
                body: '@' + me + ' sent you a friend request.',
                related_id: request.id
              });

              if (noticeError) console.error('Friend notification failed:', noticeError.message);

              reply({ type: 'friend_request_result', ok: true, username: target });

              const recipient = bappUsers.get(target);
              if (recipient && recipient.readyState === WebSocket.OPEN) {
                recipient.send(JSON.stringify({
                  type: 'notification_new',
                  notification: {
                    username: target,
                    actor_username: me,
                    type: 'friend_request',
                    title: 'New friend request',
                    body: '@' + me + ' sent you a friend request.',
                    related_id: request.id,
                    is_read: false
                  }
                }));
                recipient.send(JSON.stringify({ type: 'social_refresh' }));
              }
              return;
            }

            if (data.type === 'respond_friend_request') {
              const requestId = String(data.requestId || '');
              const decision = data.action === 'accept' ? 'accepted'
                : data.action === 'decline' ? 'declined' : '';

              if (!requestId || !decision) {
                reply({ type: 'friend_request_response', ok: false, message: 'Invalid request.' });
                return;
              }

              const { data: request, error: updateError } = await supabase
                .from('friend_requests')
                .update({ status: decision, updated_at: new Date().toISOString() })
                .eq('id', requestId)
                .eq('receiver_username', me)
                .eq('status', 'pending')
                .select().maybeSingle();

              if (updateError) throw updateError;

              if (!request) {
                reply({ type: 'friend_request_response', ok: false, message: 'Request not found or already handled.' });
                return;
              }

              const title = decision === 'accepted' ? 'Friend request accepted' : 'Friend request declined';
              const body = decision === 'accepted'
                ? '@' + me + ' accepted your friend request.'
                : '@' + me + ' declined your friend request.';

              const { error: noticeError } = await supabase.from('notifications').insert({
                username: request.sender_username,
                actor_username: me,
                type: decision === 'accepted' ? 'friend_request_accepted' : 'friend_request_declined',
                title,
                body,
                related_id: request.id
              });

              if (noticeError) throw noticeError;

              reply({ type: 'friend_request_response', ok: true, action: decision });

              const sender = bappUsers.get(request.sender_username);
              if (sender && sender.readyState === WebSocket.OPEN) {
                sender.send(JSON.stringify({ type: 'notification_new', notification: {
                  actor_username: me,
                  type: decision === 'accepted' ? 'friend_request_accepted' : 'friend_request_declined',
                  title,
                  body,
                  related_id: request.id,
                  is_read: false
                }}));
                sender.send(JSON.stringify({ type: 'social_refresh' }));
              }

              reply({ type: 'social_refresh' });
              return;
            }

            if (data.type === 'accept_message_request' || data.type === 'delete_message_request') {
              const requestId = String(data.requestId || '');
              const decision = data.type === 'accept_message_request' ? 'accepted' : 'deleted';

              if (!requestId) {
                reply({ type: 'message_request_action_result', ok: false, message: 'Invalid request.' });
                return;
              }

              const { data: request, error: updateError } = await supabase
                .from('message_requests')
                .update({ status: decision, updated_at: new Date().toISOString() })
                .eq('id', requestId)
                .eq('receiver_username', me)
                .eq('status', 'pending')
                .select()
                .maybeSingle();

              if (updateError) throw updateError;
              if (!request) {
                reply({ type: 'message_request_action_result', ok: false, message: 'Request not found or already handled.' });
                return;
              }

              const accepted = decision === 'accepted';
              const title = accepted ? 'Message request accepted' : 'Message request deleted';
              const body = accepted
                ? '@' + me + ' accepted your message request.'
                : '@' + me + ' deleted your message request.';

              const { error: noticeError } = await supabase.from('notifications').insert({
                username: request.sender_username,
                actor_username: me,
                type: accepted ? 'message_request_accepted' : 'message_request_deleted',
                title,
                body,
                related_id: request.id
              });
              if (noticeError) throw noticeError;

              if (accepted) {
                ws.send(JSON.stringify({
                  type: 'new_message',
                  from: request.sender_username,
                  text: request.message_text || '',
                  isImage: request.is_image || false,
                  isVoice: request.is_voice || false,
                  isVideo: request.is_video || false,
                  msgId: request.msg_id || undefined,
                  replyData: request.reply_data || null,
                  isWhisper: request.is_whisper || false,
                  bubbleColor: request.bubble_color || null
                }));
              }

              reply({ type: 'message_request_action_result', ok: true, action: decision, requestId });

              const sender = bappUsers.get(request.sender_username);
              if (sender && sender.readyState === WebSocket.OPEN) {
                sender.send(JSON.stringify({
                  type: 'notification_new',
                  notification: {
                    actor_username: me,
                    type: accepted ? 'message_request_accepted' : 'message_request_deleted',
                    title,
                    body,
                    related_id: request.id,
                    is_read: false
                  }
                }));
                sender.send(JSON.stringify({
                  type: accepted ? 'message_request_accepted' : 'message_request_deleted',
                  username: me,
                  requestId: request.id,
                  message: request.message_text || '',
                  isImage: request.is_image || false,
                  isVoice: request.is_voice || false,
                  isVideo: request.is_video || false,
                  msgId: request.msg_id || null,
                  replyData: request.reply_data || null,
                  isWhisper: request.is_whisper || false,
                  bubbleColor: request.bubble_color || null
                }));
                sender.send(JSON.stringify({ type: 'social_refresh' }));
              }

              reply({ type: 'social_refresh' });
              return;
            }

            if (data.type === 'mark_notifications_read') {
              const { error } = await supabase.from('notifications')
                .update({ is_read: true })
                .eq('username', me).eq('is_read', false);

              if (error) throw error;
              reply({ type: 'notifications_marked_read' });
              return;
            }
          } catch (error) {
            console.error('BAPP social error:', error.message);
            reply({ type: 'social_error', message: 'The request could not be completed. Please try again.' });
          }

          return;
        }
        // --- END BAPP FRIENDS AND NOTIFICATIONS ---

        if (data.type === 'get_discover_users') {
            const me = String(data.from || '').trim().toLowerCase();
            const sendResults = (users) => {
                const matches = Object.keys(users || {})
                    .filter(username => {
                        const name = username.toLowerCase();
                        const profile = users[username] || {};
                        return name !== me && profile.profileVisibility !== 'private';
                    })
                    .map(username => ({
                        username,
                        profile: users[username] || { name: username }
                    }));
                ws.send(JSON.stringify({ type: 'discover_users', matches }));
            };

            if (supabase) {
                supabase.from('user').select('username, profile').then(({ data: rows, error }) => {
                    if (error) {
                        console.error("Supabase discover users:", error.message);
                        ws.send(JSON.stringify({ type: 'discover_users', matches: [] }));
                        return;
                    }
                    const users = {};
                    (rows || []).forEach(row => {
                        if (row.username) users[row.username] = row.profile || { name: row.username };
                    });
                    sendResults(users);
                });
            } else {
                let users = {};
                try {
                    users = fs.existsSync(USERS_FILE)
                        ? JSON.parse(fs.readFileSync(USERS_FILE, 'utf8') || '{}')
                        : {};
                } catch (e) {}
                if (!Object.keys(users).length && typeof allUsers === 'object' && allUsers) {
                    users = allUsers;
                }
                sendResults(users);
            }
            return;
        }

        if (data.type === 'search_user') {
            const query = String(data.query || '').trim().toLowerCase();
            const me = String(data.from || '').trim().toLowerCase();
            if (!query) {
                ws.send(JSON.stringify({ type: 'search_result', matches: [] }));
                return;
            }
            if (supabase) {
                supabase.from('user').select('username, profile').ilike('username', `%${query}%`).then(({ data: rows, error }) => {
                    if (error) {
                        console.error("❌ Supabase search_user:", error.message);
                        ws.send(JSON.stringify({ type: 'search_result', matches: [] }));
                        return;
                    }
                    const matches = (rows || [])
                        .filter(r => {
                            const u = String(r.username || '').toLowerCase();
                            const privateProfile = r.profile && r.profile.profileVisibility === 'private';
                            return u !== me && (!privateProfile || u === query);
                        })
                        .map(r => ({ username: r.username, profile: r.profile || { name: r.username } }));
                    ws.send(JSON.stringify({ type: 'search_result', matches }));
                });
            } else {
                let users = {};
                try { users = fs.existsSync(USERS_FILE) ? JSON.parse(fs.readFileSync(USERS_FILE, "utf8") || "{}") : {}; } catch (e) {}
                if (Object.keys(users).length === 0 && typeof allUsers === "object" && allUsers) users = allUsers;
                const matches = Object.keys(users)
                    .filter(u => {
                    const name = u.toLowerCase();
                    const privateProfile = users[u] && users[u].profileVisibility === 'private';
                    return name !== me && name.includes(query) && (!privateProfile || name === query);
                })
                    .map(u => ({ username: u, profile: users[u] }));
                ws.send(JSON.stringify({ type: 'search_result', matches }));
            }
        }

        if (data.type === 'get_profile') {
            const target = String(data.username || '').trim().toLowerCase();
            if (!target) return;

            if (supabase) {
                supabase.from('user').select('username, profile')
                    .eq('username', target).maybeSingle()
                    .then(({ data: row, error }) => {
                        ws.send(JSON.stringify({
                            type: 'profile_data',
                            username: target,
                            profile: !error && row ? row.profile : null
                        }));
                    });
            } else {
                let users = {};
                try {
                    users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8') || '{}');
                } catch (e) {}
                ws.send(JSON.stringify({
                    type: 'profile_data',
                    username: target,
                    profile: users[target] || null
                }));
            }
        }

        if (data.type === 'recording') {
            if (bappUsers.has(data.to)) {
                bappUsers.get(data.to).send(JSON.stringify({ type: 'recording', from: data.from, isRecording: data.isRecording }));
            }
        }

        if (data.type === 'typing') {
            const sender = String(data.from || '').trim().toLowerCase();
            const recipient = String(data.to || '').trim().toLowerCase();
            if (!stealthUsers.has(sender) && bappUsers.has(recipient)) {
                bappUsers.get(recipient).send(JSON.stringify({ type: 'typing', from: sender, isTyping: data.isTyping }));
            }
        }

        if (data.type === 'stealth_mode') {
            const uname = String(data.username || '').trim().toLowerCase();
            if (!uname || ws.bappUsername !== uname) return;
            if (data.enabled) stealthUsers.add(uname);
            else {
                stealthUsers.delete(uname);
                releaseStealthReceiptsForRecipient(uname);
            }
            broadcastOnlineUsers();
            return;
        }

        if (data.type === 'read_receipt') {
            const reader = String(data.from || '').trim().toLowerCase();
            const sender = String(data.to || '').trim().toLowerCase();
            if (!reader || ws.bappUsername !== reader || !sender) return;
            if (stealthUsers.has(reader)) {
                deferStealthReceipt(reader, sender, 'read');
            } else if (bappUsers.has(sender)) {
                bappUsers.get(sender).send(JSON.stringify({ type: 'read_receipt', from: reader }));
            }
        }

        if (data.type === 'delete_message') {
            const { to, from, msgId } = data;
            if (bappUsers.has(to)) {
                bappUsers.get(to).send(JSON.stringify({ type: 'message_deleted', msgId: msgId, from: from }));
            }
        }

        
        if (data.type === 'create_group') {
            const { groupId, groupName, members, creator } = data;
            members.forEach(member => {
                if (member !== creator) {
                    const targetWs = bappUsers.get(member);
                    if (targetWs && targetWs.readyState === 1) {
                        targetWs.send(JSON.stringify({ type: 'group_created', groupId, groupName, members }));
                        targetWs.send(JSON.stringify({
                            type: 'new_message', from: creator, text: "👋 You were added to the group: " + groupName,
                            msgId: Date.now().toString(), isGroup: true, groupId: groupId, groupMembers: members, bubbleColor: '#005c4b'
                        }));
                    } else {
                        // OFFLINE USER: Save group event to database
                        let db = {};
                        try { db = JSON.parse(fs.readFileSync(DB_FILE)); } catch(e) {}
                        if (!db[member]) db[member] = [];
                        db[member].push({
                            isGroupEvent: true, groupId: groupId, groupName: groupName, members: members, creator: creator,
                            text: "👋 You were added to the group: " + groupName, from: creator, msgId: Date.now().toString(), isGroup: true
                        });
                        try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch(e) {}
                    }
                }
            });
        }

        if (data.type === 'add_group_member') {
            const { groupId, newMember } = data;
            const targetWs = bappUsers.get(newMember);
            if (targetWs && targetWs.readyState === 1) {
                targetWs.send(JSON.stringify({ type: 'added_to_group', groupId }));
            }
        }

        if (data.type === 'sync_ack') {
    const username = ws.bappUsername;
    const pending = username && pendingOfflineSync.get(username);
    if (pending && pending.ws === ws) {
        try {
            const db = fs.existsSync(DB_FILE)
                ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8') || '{}')
                : {};
            const current = Array.isArray(db[username]) ? db[username] : [];
            const batch = pending.messages;
            const matches = current.length >= batch.length &&
                batch.every((msg, i) => JSON.stringify(current[i]) === JSON.stringify(msg));

            if (matches) {
                db[username] = current.slice(batch.length);
                fs.writeFileSync(DB_FILE, JSON.stringify(db));
                console.log(`✅ Offline sync complete for ${username}`);
            } else {
                console.log(`⚠️ Offline queue changed; kept messages for ${username}`);
            }
        } catch (e) {
            console.error('❌ Offline ACK error:', e.message);
        }
        pendingOfflineSync.delete(username);
    }
}

if (data.type === 'send_message') {
            const { to, from, text, isImage, isVoice, msgId, replyData, isWhisper, isVideo, bubbleColor, isGroup, groupMembers } = data;
            const cleanTo = to ? to.trim().toLowerCase() : null;
            if (!cleanTo) return;
            
            console.log(`📩 Msg from [${from}] to [${cleanTo}] isGroup: ${isGroup} | Members: ${JSON.stringify(groupMembers)}`);

            // --- GROUP MESSAGE ROUTING ---
            // If groupMembers is empty, try to get them from the database
            if (isGroup && (!groupMembers || groupMembers.length === 0)) {
                try {
                    // We don't have group storage on the server, so we can't easily get members
                    // Instead, just trust the sender's member list
                } catch(e) {}
            }
            
            if (isGroup && groupMembers && groupMembers.length > 0) {
                groupMembers.forEach(member => {
                    if (member === from) return; // Don't send to yourself
                    const targetWs = bappUsers.get(member);
                    if (targetWs && targetWs.readyState === 1) {
                        targetWs.send(JSON.stringify({
                            type: 'new_message', from: from, text: text, isImage: isImage || false, isVoice: isVoice || false,
                            msgId: msgId, replyData: replyData, isWhisper: isWhisper || false, isVideo: isVideo || false, 
                            bubbleColor: bubbleColor, isGroup: true, groupId: cleanTo, groupMembers: groupMembers
                        }));
                    } else {
                        // Save for offline member
                        let db = {};
                        try { db = JSON.parse(fs.readFileSync(DB_FILE)); } catch(e) {}
                        if (!db[member]) db[member] = [];
                        db[member].push({
                            from: from, text: saveImageToFile(text, isImage), isImage: isImage || false, isVoice: isVoice || false, isVideo: isVideo || false,
                            msgId: msgId, replyData: replyData, isWhisper: isWhisper || false, bubbleColor: bubbleColor,
                            isGroup: true, groupId: cleanTo, groupMembers: groupMembers
                        });
                        try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch(e) {}
                    }
                });
                ws.send(JSON.stringify({ type: 'delivered_receipt', to: cleanTo }));
                return; // Stop here so it doesn't run the single-user logic below
            }

            // --- MESSAGE REQUEST GATE FOR NON-FRIENDS ---
            const senderUsername = String(ws.bappUsername || '').trim().toLowerCase();

            if (!senderUsername || !supabase) {
                ws.send(JSON.stringify({
                    type: 'message_request_error',
                    message: 'Message requests are temporarily unavailable.'
                }));
                return;
            }

            try {
                const { data: friendship, error: friendError } = await supabase
                    .from('friend_requests')
                    .select('id')
                    .eq('status', 'accepted')
                    .or(`and(sender_username.eq.${senderUsername},receiver_username.eq.${cleanTo}),and(sender_username.eq.${cleanTo},receiver_username.eq.${senderUsername})`)
                    .limit(1)
                    .maybeSingle();

                if (friendError) throw friendError;

                const { data: acceptedMessageRequest, error: acceptedRequestError } = await supabase
                    .from('message_requests')
                    .select('id')
                    .eq('status', 'accepted')
                    .or(`and(sender_username.eq.${senderUsername},receiver_username.eq.${cleanTo}),and(sender_username.eq.${cleanTo},receiver_username.eq.${senderUsername})`)
                    .limit(1)
                    .maybeSingle();

                if (acceptedRequestError) throw acceptedRequestError;

                if (!friendship && !acceptedMessageRequest) {
                    const { data: existingRequest, error: requestError } = await supabase
                        .from('message_requests')
                        .select('*')
                        .eq('sender_username', senderUsername)
                        .eq('receiver_username', cleanTo)
                        .maybeSingle();

                    if (requestError) throw requestError;

                    if (existingRequest) {
                        if (existingRequest.status !== 'accepted') {
                            ws.send(JSON.stringify({
                                type: 'message_request_blocked',
                                to: cleanTo,
                                message: 'You already sent a message request. Wait for their response.'
                            }));
                            return;
                        }
                    } else {
                        const requestId = require('crypto').randomUUID();

                        const { error: insertError } = await supabase
                            .from('message_requests')
                            .insert({
                                id: requestId,
                                sender_username: senderUsername,
                                receiver_username: cleanTo,
                                message_text: text || '',
                                is_image: isImage || false,
                                is_voice: isVoice || false,
                                is_video: isVideo || false,
                                msg_id: msgId || null,
                                reply_data: replyData || null,
                                is_whisper: isWhisper || false,
                                bubble_color: bubbleColor || null,
                                status: 'pending'
                            });

                        if (insertError) throw insertError;

                        const { error: noticeError } = await supabase
                            .from('notifications')
                            .insert({
                                username: cleanTo,
                                actor_username: senderUsername,
                                type: 'message_request',
                                title: 'New message request',
                                body: '@' + senderUsername + ' sent you a message request.',
                                related_id: requestId,
                                is_read: false
                            });

                        if (noticeError) throw noticeError;

                        ws.send(JSON.stringify({
                            type: 'message_request_sent',
                            to: cleanTo,
                            msgId: msgId || null,
                            message: 'Message request sent. Wait for them to accept.'
                        }));

                        const recipient = bappUsers.get(cleanTo);
                        if (recipient && recipient.readyState === WebSocket.OPEN) {
                            recipient.send(JSON.stringify({ type: 'notification_new' }));
                            recipient.send(JSON.stringify({ type: 'social_refresh' }));
                        }

                        return;
                    }
                }
            } catch (requestGateError) {
                console.error('BAPP message request error:', requestGateError.message);
                ws.send(JSON.stringify({
                    type: 'message_request_error',
                    message: 'Could not send this message request. Please try again.'
                }));
                return;
            }

            // --- SINGLE USER MESSAGE ROUTING ---
            const targetWs = bappUsers.get(cleanTo);
            let delivered = false;

            if (targetWs && targetWs.readyState === 1) {
                try {
                    targetWs.send(JSON.stringify({
                        type: 'new_message',
                        from: from,
                        text: text,
                        isImage: isImage || false,
                        isVoice: isVoice || false,
                        msgId: msgId,
                        replyData: replyData,
                        isWhisper: isWhisper || false,
                        isVideo: isVideo || false,
                        bubbleColor: bubbleColor
                    }));
                    delivered = true;
                } catch (err) {
                    console.log("⚠️ Ghost socket detected. Cleaning up...");
                    bappUsers.delete(cleanTo);
                }
            }

            if (delivered) {
                if (stealthUsers.has(cleanTo)) {
                    deferStealthReceipt(cleanTo, String(from).trim().toLowerCase(), 'delivered');
                } else {
                    ws.send(JSON.stringify({ type: 'delivered_receipt', to: cleanTo }));
                }
                console.log("✅ Delivered (Receipt Sent)");
            } else {
                let db = {};
                try {
                    db = JSON.parse(fs.readFileSync(DB_FILE));
                } catch(e) { console.log("DB was empty or corrupted, creating new."); }
                
                if (!db[cleanTo]) db[cleanTo] = [];
                // CONVERT IMAGE TO FILE BEFORE SAVING TO DB
                let savedText = text;
                if (isImage && text && text.startsWith('data:image')) {
                    savedText = saveImageToFile(text, true);
                }

                db[cleanTo].push({
                    from: from,
                    text: savedText,
                    isImage: isImage || false,
                    isVoice: isVoice || false,
                    isVideo: isVideo || false,
                    msgId: msgId,
                    replyData: replyData,
                    isWhisper: isWhisper || false,
                    bubbleColor: bubbleColor
                });
                try {
                    const jsonStr = JSON.stringify(db);
                    if (jsonStr.length > 100 * 1024 * 1024) {
                        console.warn("⚠️ Offline DB is over 100MB! Clearing old images...");
                        for (let user in db) {
                            db[user].forEach(m => {
                                if (m.isImage) { m.text = "📷 [Image removed - too large]"; m.isImage = false; }
                            });
                        }
                    }
                    fs.writeFileSync(DB_FILE, JSON.stringify(db));
                    console.log("💾 Offline Saved (" + (JSON.stringify(db).length / 1024).toFixed(1) + " KB)");
                } catch(e) { console.error("❌ Failed to save offline DB:", e); }
            }
        }
    });

    ws.on('close', () => {
    const username = ws.bappUsername;
    if (username && bappUsers.get(username) === ws) {
        bappUsers.delete(username);
        const pending = pendingOfflineSync.get(username);
        if (pending && pending.ws === ws) pendingOfflineSync.delete(username);
        console.log(`🔴 Disconnected: ${username}`);
        broadcastOnlineUsers();
    }
});
});

// --- HEARTBEAT: drop dead sockets ---
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
});
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  });
}, 25000);
