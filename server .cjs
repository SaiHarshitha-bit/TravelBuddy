const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');

// ---------- Config ----------
const { MONGO_URI, JWT_SECRET } = process.env;
if (!MONGO_URI || !JWT_SECRET) {
  console.error('❌ MONGO_URI and JWT_SECRET environment variables must be set');
  process.exit(1);
}
const PORT = process.env.PORT || 8080;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// Token-based auth (no cookies), so open CORS is OK. Tighten later if you want.
app.use(cors());
app.use(express.json());

// ---------- Models ----------
const ObjectId = mongoose.Schema.Types.ObjectId;

const User = mongoose.model('User', new mongoose.Schema({
  email: { type: String, required: true, unique: true },
  username: String,
  password: { type: String, required: true },
  isAdmin: { type: Boolean, default: false },
  isVerified: { type: Boolean, default: false },
  reputationScore: { type: Number, default: 5 },
  avatar: { type: String, default: '/images/default-avatar.png' },
  locationImage: { type: String, default: '/images/default-location.jpg' },
  emergencyContact: { name: String, phone: String },
  blockedUsers: [{ type: ObjectId, ref: 'User' }],
  reportedBy: [{ reporterId: { type: ObjectId, ref: 'User' }, reason: String }]
}));

const Trip = mongoose.model('Trip', new mongoose.Schema({
  creatorId: { type: ObjectId, ref: 'User', required: true },
  destination: { type: String, required: true },
  budget: { type: Number, default: 0 },
  travelDates: { start: Date, end: Date },
  genderPreference: { type: String, default: 'any' },
  interests: [String],
  description: { type: String, default: '' },
  joinRequests: [{ type: ObjectId, ref: 'User' }]
}, { timestamps: true }));

const Message = mongoose.model('Message', new mongoose.Schema({
  senderId: { type: ObjectId, ref: 'User', required: true },
  receiverId: { type: ObjectId, ref: 'User', required: true },
  read: { type: Boolean, default: false },
  message: { type: String, required: true }
}, { timestamps: true }));

const JoinRequest = mongoose.model('JoinRequest', new mongoose.Schema({
  tripId: { type: ObjectId, ref: 'Trip', required: true },
  requesterId: { type: ObjectId, ref: 'User', required: true },
  ownerId: { type: ObjectId, ref: 'User', required: true },
  status: { type: String, enum: ['pending', 'accepted', 'declined'], default: 'pending' }
}, { timestamps: true }));

const Notification = mongoose.model('Notification', new mongoose.Schema({
  userId: { type: ObjectId, ref: 'User', required: true, index: true },
  type: String,
  text: String,
  read: { type: Boolean, default: false }
}, { timestamps: true }));

async function notify(userId, type, text) {
  const n = await Notification.create({ userId, type, text });
  io.to(`user:${userId}`).emit('notification', n);
}

const GroupMessage = mongoose.model('GroupMessage', new mongoose.Schema({
  destination: { type: String, required: true, index: true },
  senderId: { type: ObjectId, ref: 'User', required: true },
  senderEmail: String,
  message: { type: String, required: true }
}, { timestamps: true }));

const Post = mongoose.model('Post', new mongoose.Schema({
  creatorId: { type: ObjectId, ref: 'User', required: true },
  creatorEmail: String,
  content: { type: String, required: true },
  mediaUrl: String,
  likes: [String],
  comments: [{ userEmail: String, text: String }]
}, { timestamps: true }));

// ---------- Helpers ----------
function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.userId = payload.userId;
    req.userEmail = payload.email;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or missing token', message: 'Please log in again' });
  }
}

async function adminOnly(req, res, next) {
  const u = await User.findById(req.userId, 'isAdmin');
  if (!u || !u.isAdmin) return res.status(403).json({ error: 'Admin only' });
  next();
}

const signToken = (user) =>
  jwt.sign({ userId: user._id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

const publicUser = (u) => ({
  _id: u._id,
  email: u.email,
  username: u.username,
  isAdmin: u.isAdmin,
  avatar: u.avatar,
  locationImage: u.locationImage
});

const serverError = (res, msg) => (err) => {
  console.error(msg, err);
  res.status(500).json({ error: msg, message: msg });
};

// Any route with :id gets its ObjectId validated first
app.param('id', (req, res, next, id) =>
  mongoose.isValidObjectId(id) ? next() : res.status(400).json({ error: 'Invalid id' }));

// ---------- Basic routes ----------
app.get('/', (req, res) => res.send('TravelBuddy Startup API is Live!'));

app.get('/users', async (req, res) => {
  try {
    res.json(await User.find({}, 'email username'));
  } catch (err) { serverError(res, 'Could not fetch users')(err); }
});

// ---------- Auth ----------
app.post('/api/auth/signup', async (req, res) => {
  try {
    const { email, password, username } = req.body;
    if (!email || !password || password.length < 6) {
      return res.status(400).json({ success: false, message: 'Email and a password of 6+ characters are required' });
    }
    if (await User.findOne({ email })) {
      return res.status(400).json({ success: false, message: 'User already exists' });
    }
    const user = await User.create({
      email,
      username: username || email.split('@')[0],
      password: await bcrypt.hash(password, 10)
    });
    res.status(201).json({
      success: true,
      message: 'Account created successfully',
      token: signToken(user),
      user: publicUser(user)
    });
  } catch (err) {
    console.error(err);
    res.status(400).json({ success: false, message: 'Signup failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ success: false, message: 'User not found' });
    if (!(await bcrypt.compare(password || '', user.password))) {
      return res.status(400).json({ success: false, message: 'Invalid password' });
    }
    res.json({
      success: true,
      message: 'Login successful',
      token: signToken(user),
      user: publicUser(user)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Login failed' });
  }
});

// ---------- Trips ----------
app.post('/api/trips', auth, async (req, res) => {
  try {
    const { destination, budget, startDate, endDate, genderPreference, interests, description } = req.body;
    if (!destination || !startDate || !endDate) {
      return res.status(400).json({ error: 'destination, startDate and endDate are required' });
    }
    const trip = await Trip.create({
      creatorId: req.userId,
      destination: String(destination).trim(),
      budget: Number(budget) || 0,
      travelDates: { start: new Date(startDate), end: new Date(endDate) },
      genderPreference: genderPreference || 'any',
      interests: (Array.isArray(interests) ? interests : []).map(s => String(s).trim()).filter(Boolean),
      description: description || ''
    });
    res.status(201).json(trip);
  } catch (err) { serverError(res, 'Could not create trip')(err); }
});

app.get('/api/trips', auth, async (req, res) => {
  try {
    const trips = await Trip.find().sort({ createdAt: -1 }).limit(50).populate('creatorId', 'email');
    res.json(trips.filter(t => t.creatorId)); // skip trips whose creator was deleted
  } catch (err) { serverError(res, 'Could not load trips')(err); }
});

app.post('/api/trips/:id/join', auth, async (req, res) => {
  try {
    const trip = await Trip.findById(req.params.id);
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    if (String(trip.creatorId) === String(req.userId)) {
      return res.status(400).json({ error: 'You cannot join your own trip' });
    }
    const exists = await JoinRequest.findOne({ tripId: trip._id, requesterId: req.userId });
    if (exists) return res.json({ message: `You already sent a request (${exists.status})` });
    await JoinRequest.create({ tripId: trip._id, requesterId: req.userId, ownerId: trip.creatorId });
    await notify(trip.creatorId, 'join_request', `${req.userEmail.split('@')[0]} wants to join your ${trip.destination} trip`);
    res.json({ message: 'Join request sent!' });
  } catch (err) { serverError(res, 'Could not send join request')(err); }
});

// ---------- Matching ----------
app.get('/api/users/matches/all', auth, async (req, res) => {
  try {
    const mine = await Trip.find({ creatorId: req.userId });
    if (!mine.length) return res.json([]);
    const others = await Trip.find({ creatorId: { $ne: req.userId } })
      .populate('creatorId', 'email reputationScore');

    const matches = [];
    for (const m of mine) {
      for (const o of others) {
        if (!o.creatorId) continue;
        if (o.destination.toLowerCase() !== m.destination.toLowerCase()) continue;
        const overlap = m.travelDates.start <= o.travelDates.end && o.travelDates.start <= m.travelDates.end;
        if (!overlap) continue;

        let score = 60;
        const theirs = o.interests.map(i => i.toLowerCase());
        const common = m.interests.filter(i => theirs.includes(i.toLowerCase())).length;
        score += Math.min(common * 10, 20);
        if (m.budget && o.budget) {
          const diff = Math.abs(m.budget - o.budget) / Math.max(m.budget, o.budget);
          score += Math.round((1 - diff) * 20);
        } else {
          score += 10;
        }
        matches.push({
          user: { email: o.creatorId.email, reputationScore: o.creatorId.reputationScore },
          trip: { destination: o.destination },
          matchScore: Math.min(score, 100)
        });
      }
    }
    matches.sort((a, b) => b.matchScore - a.matchScore);
    res.json(matches);
  } catch (err) { serverError(res, 'Could not calculate matches')(err); }
});

// ---------- Direct message history ----------
app.get('/api/messages/conversation/:id', auth, async (req, res) => {
  try {
    const other = req.params.id;
    const msgs = await Message.find({
      $or: [
        { senderId: req.userId, receiverId: other },
        { senderId: other, receiverId: req.userId }
      ]
    }).sort({ createdAt: -1 }).limit(200);
    await Message.updateMany({ senderId: other, receiverId: req.userId, read: false }, { read: true });
    res.json(msgs.reverse());
  } catch (err) { serverError(res, 'Could not load conversation')(err); }
});

// ---------- Group rooms ----------
const DEFAULT_ROOMS = ['goa', 'manali', 'kerala', 'himachal'];

app.get('/api/rooms', auth, async (req, res) => {
  try {
    const dests = await Trip.distinct('destination');
    const set = new Set([...DEFAULT_ROOMS, ...dests.map(d => d.toLowerCase().trim())]);
    res.json([...set].map(d => ({
      destination: d,
      name: `${d.charAt(0).toUpperCase()}${d.slice(1)} Trip Room`
    })));
  } catch (err) { serverError(res, 'Could not load rooms')(err); }
});

app.get('/api/rooms/:destination/history', auth, async (req, res) => {
  try {
    const dest = req.params.destination.toLowerCase().trim();
    const msgs = await GroupMessage.find({ destination: dest }).sort({ createdAt: -1 }).limit(100);
    res.json(msgs.reverse());
  } catch (err) { serverError(res, 'Could not load room history')(err); }
});

// ---------- Feed ----------
app.get('/api/feed', auth, async (req, res) => {
  try {
    res.json(await Post.find().sort({ createdAt: -1 }).limit(50));
  } catch (err) { serverError(res, 'Could not load feed')(err); }
});

app.post('/api/feed', auth, async (req, res) => {
  try {
    const content = String(req.body.content || '').trim();
    if (!content) return res.status(400).json({ error: 'Content is required' });
    const post = await Post.create({
      creatorId: req.userId,
      creatorEmail: req.userEmail,
      content: content.slice(0, 2000),
      mediaUrl: req.body.mediaUrl || undefined
    });
    res.status(201).json(post);
  } catch (err) { serverError(res, 'Could not publish post')(err); }
});

app.post('/api/feed/:id/like', auth, async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    const uid = String(req.userId);
    const i = post.likes.indexOf(uid);
    if (i >= 0) post.likes.splice(i, 1); else post.likes.push(uid);
    await post.save();
    res.json({ likes: post.likes.length });
  } catch (err) { serverError(res, 'Could not like post')(err); }
});

app.post('/api/feed/:id/comment', auth, async (req, res) => {
  try {
    const text = String(req.body.text || '').trim().slice(0, 500);
    if (!text) return res.status(400).json({ error: 'Comment is empty' });
    const post = await Post.findById(req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    post.comments.push({ userEmail: req.userEmail, text });
    await post.save();
    res.status(201).json(post);
  } catch (err) { serverError(res, 'Could not add comment')(err); }
});

// ---------- Expense splitter ----------
app.post('/api/split/calculate', auth, (req, res) => {
  const hotel = Number(req.body.hotelCost) || 0;
  const food = Number(req.body.foodCost) || 0;
  const transport = Number(req.body.transportCost) || 0;
  const count = Math.max(1, parseInt(req.body.companionsCount, 10) || 1);
  const totalCost = hotel + food + transport;
  res.json({
    totalCost,
    companionsCount: count,
    perPersonShare: Math.round((totalCost / count) * 100) / 100
  });
});

// ---------- Safety ----------
app.put('/api/safety/emergency', auth, async (req, res) => {
  try {
    const { name, phone } = req.body;
    if (!name || !phone) return res.status(400).json({ error: 'Name and phone are required' });
    await User.updateOne({ _id: req.userId }, { emergencyContact: { name, phone } });
    res.json({ message: 'Emergency contact updated' });
  } catch (err) { serverError(res, 'Could not update emergency contact')(err); }
});

app.post('/api/safety/sos', auth, async (req, res) => {
  try {
    const user = await User.findById(req.userId, 'email emergencyContact');
    const when = new Date().toISOString();
    console.warn(`🚨 SOS from ${user.email} at ${when}`);
    // NOTE: this only logs the alert. To really notify someone, plug in SMS/email (e.g. Twilio) here.
    const ec = user.emergencyContact && user.emergencyContact.phone
      ? `${user.emergencyContact.name} (${user.emergencyContact.phone})`
      : 'none saved';
    res.json({ alertMessage: `SOS logged at ${when}. Emergency contact on file: ${ec}` });
  } catch (err) { serverError(res, 'Could not log SOS')(err); }
});

app.post('/api/safety/report', auth, async (req, res) => {
  try {
    const { targetUserId, reason } = req.body;
    if (!mongoose.isValidObjectId(targetUserId)) return res.status(400).json({ error: 'Invalid user' });
    if (String(targetUserId) === String(req.userId)) return res.status(400).json({ error: 'You cannot report yourself' });
    const r = await User.updateOne(
      { _id: targetUserId },
      { $push: { reportedBy: { reporterId: req.userId, reason: reason || 'No reason given' } } }
    );
    if (!r.matchedCount) return res.status(404).json({ error: 'User not found' });
    res.json({ message: 'Report submitted. Our team will review it.' });
  } catch (err) { serverError(res, 'Could not submit report')(err); }
});

app.post('/api/safety/block', auth, async (req, res) => {
  try {
    const { targetUserId } = req.body;
    if (!mongoose.isValidObjectId(targetUserId)) return res.status(400).json({ error: 'Invalid user' });
    if (String(targetUserId) === String(req.userId)) return res.status(400).json({ error: 'You cannot block yourself' });
    await User.updateOne({ _id: req.userId }, { $addToSet: { blockedUsers: targetUserId } });
    res.json({ message: 'User blocked' });
  } catch (err) { serverError(res, 'Could not block user')(err); }
});

// ---------- Admin ----------
app.get('/api/admin/reports', auth, adminOnly, async (req, res) => {
  try {
    const flagged = await User.find({ 'reportedBy.0': { $exists: true } }, 'email reportedBy')
      .populate('reportedBy.reporterId', 'email');
    res.json(flagged);
  } catch (err) { serverError(res, 'Could not load reports')(err); }
});

app.delete('/api/admin/users/:id', auth, adminOnly, async (req, res) => {
  try {
    if (String(req.params.id) === String(req.userId)) {
      return res.status(400).json({ error: 'You cannot delete your own account' });
    }
    await User.findByIdAndDelete(req.params.id);
    res.json({ message: 'Account suspended' });
  } catch (err) { serverError(res, 'Could not suspend account')(err); }
});

app.put('/api/admin/verify/:id', auth, adminOnly, async (req, res) => {
  try {
    await User.updateOne({ _id: req.params.id }, { isVerified: !!req.body.status });
    res.json({ message: 'Verification updated' });
  } catch (err) { serverError(res, 'Could not update verification')(err); }
});

// ---------- Inbox / requests / notifications ----------
app.get('/api/inbox', auth, async (req, res) => {
  try {
    const me = String(req.userId);
    const msgs = await Message.find({ $or: [{ senderId: me }, { receiverId: me }] }).sort({ createdAt: -1 }).limit(500);
    const convs = new Map();
    for (const m of msgs) {
      const other = String(m.senderId) === me ? String(m.receiverId) : String(m.senderId);
      if (!convs.has(other)) convs.set(other, { userId: other, lastMessage: m.message, lastAt: m.createdAt, unread: 0 });
      if (String(m.receiverId) === me && m.read === false) convs.get(other).unread++;
    }
    const users = await User.find({ _id: { $in: [...convs.keys()] } }, 'email');
    const emailOf = Object.fromEntries(users.map(u => [String(u._id), u.email]));
    res.json([...convs.values()].filter(c => emailOf[c.userId]).map(c => ({ ...c, email: emailOf[c.userId] })));
  } catch (err) { serverError(res, 'Could not load inbox')(err); }
});

app.get('/api/requests', auth, async (req, res) => {
  try {
    const incoming = await JoinRequest.find({ ownerId: req.userId }).sort({ createdAt: -1 }).limit(50)
      .populate('requesterId', 'email').populate('tripId', 'destination');
    const sent = await JoinRequest.find({ requesterId: req.userId }).sort({ createdAt: -1 }).limit(50)
      .populate('ownerId', 'email').populate('tripId', 'destination');
    res.json({
      incoming: incoming.filter(r => r.requesterId && r.tripId),
      sent: sent.filter(r => r.ownerId && r.tripId)
    });
  } catch (err) { serverError(res, 'Could not load requests')(err); }
});

app.post('/api/requests/:id/respond', auth, async (req, res) => {
  try {
    const { action } = req.body;
    if (!['accept', 'decline'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
    const r = await JoinRequest.findById(req.params.id).populate('tripId', 'destination');
    if (!r || !r.tripId || String(r.ownerId) !== String(req.userId)) return res.status(404).json({ error: 'Request not found' });
    if (r.status !== 'pending') return res.status(400).json({ error: 'Already answered' });
    r.status = action === 'accept' ? 'accepted' : 'declined';
    await r.save();
    await notify(r.requesterId, 'request_' + r.status,
      `${req.userEmail.split('@')[0]} ${r.status} your request to join the ${r.tripId.destination} trip`);
    res.json({ message: `Request ${r.status}` });
  } catch (err) { serverError(res, 'Could not answer request')(err); }
});

app.get('/api/notifications', auth, async (req, res) => {
  try {
    res.json(await Notification.find({ userId: req.userId }).sort({ createdAt: -1 }).limit(30));
  } catch (err) { serverError(res, 'Could not load notifications')(err); }
});

app.post('/api/notifications/read', auth, async (req, res) => {
  try {
    await Notification.updateMany({ userId: req.userId, read: false }, { read: true });
    res.json({ message: 'ok' });
  } catch (err) { serverError(res, 'Could not update notifications')(err); }
});

app.get('/api/unread-count', auth, async (req, res) => {
  try {
    const [messages, notifications, requests] = await Promise.all([
      Message.countDocuments({ receiverId: req.userId, read: false }),
      Notification.countDocuments({ userId: req.userId, read: false }),
      JoinRequest.countDocuments({ ownerId: req.userId, status: 'pending' })
    ]);
    res.json({ messages, notifications, requests });
  } catch (err) { serverError(res, 'Could not load counts')(err); }
});

app.use((req, res) => res.status(404).json({ error: 'Route not found' }));

// ---------- Socket.io ----------
// The client sends its JWT in the handshake; we trust the token, never a client-supplied userId.
io.use((socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth && socket.handshake.auth.token, JWT_SECRET);
    socket.userId = String(payload.userId);
    socket.userEmail = payload.email;
    next();
  } catch {
    next(new Error('unauthorized'));
  }
});

io.on('connection', (socket) => {
  socket.join(`user:${socket.userId}`);

  socket.on('register_user', () => {}); // kept so the existing client emit is harmless

  socket.on('join_destination_room', ({ destination } = {}) => {
    const dest = String(destination || '').toLowerCase().trim();
    if (dest) socket.join(`dest:${dest}`);
  });

  socket.on('send_direct_message', async ({ receiverId, message } = {}) => {
    try {
      const text = String(message || '').trim().slice(0, 2000);
      if (!text || !mongoose.isValidObjectId(receiverId)) {
        return socket.emit('error_message', { message: 'Invalid message' });
      }
      const receiver = await User.findById(receiverId, 'blockedUsers');
      if (!receiver) return socket.emit('error_message', { message: 'User not found' });
      if (receiver.blockedUsers.some(id => String(id) === socket.userId)) {
        return socket.emit('error_message', { message: 'You cannot message this user' });
      }
      const saved = await Message.create({ senderId: socket.userId, receiverId, message: text });
      io.to(`user:${receiverId}`).emit('receive_direct_message', saved);
      socket.emit('message_sent_success', saved);
    } catch (err) {
      console.error(err);
      socket.emit('error_message', { message: 'Could not send message' });
    }
  });

  socket.on('send_group_message', async ({ destination, message } = {}) => {
    try {
      const dest = String(destination || '').toLowerCase().trim();
      const text = String(message || '').trim().slice(0, 2000);
      if (!dest || !text) return;
      socket.join(`dest:${dest}`);
      const saved = await GroupMessage.create({
        destination: dest,
        senderId: socket.userId,
        senderEmail: socket.userEmail,
        message: text
      });
      io.to(`dest:${dest}`).emit('receive_group_message', { destination: dest, message: saved });
    } catch (err) {
      console.error(err);
      socket.emit('error_message', { message: 'Could not send group message' });
    }
  });
});

// ---------- Start ----------
mongoose.connect(MONGO_URI)
  .then(() => {
    console.log('✅ Connected to MongoDB Atlas');
    server.listen(PORT, '0.0.0.0', () => console.log(`🚀 Server running on port ${PORT}`));
  })
  .catch(err => {
    console.error('❌ Database Error:', err.message);
    process.exit(1);
  });
