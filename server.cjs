const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const crypto = require('crypto');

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
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// ---------- Models ----------
const ObjectId = mongoose.Schema.Types.ObjectId;

const User = mongoose.model('User', new mongoose.Schema({
  email: { type: String, required: true, unique: true },
  username: String,
  displayName: String,
  bio: String,
  emailVerified: Boolean,
  hasPhoto: Boolean,
  photo: { mime: String, data: Buffer },
  otp: { hash: String, expires: Date, attempts: Number, purpose: String, sentAt: Date },
  password: { type: String, required: true },
  isAdmin: { type: Boolean, default: false },
  isVerified: { type: Boolean, default: false },
  reputationScore: { type: Number, default: 5 },
  avatar: { type: String, default: '/images/default-avatar.png' },
  locationImage: { type: String, default: '/images/default-location.jpg' },
  emergencyContact: { name: String, phone: String },
  blockedUsers: [{ type: ObjectId, ref: 'User' }],
  hiddenRooms: [String],
  dest: String, budget: String, state: String, city: String,
  paused: { type: Boolean, default: false },
  savedUsers: [{ type: ObjectId }],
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
  status: { type: String, default: 'open' },
  confirmedBy: [{ type: ObjectId, ref: 'User' }],
  joinRequests: [{ type: ObjectId, ref: 'User' }]
}, { timestamps: true }));

const Message = mongoose.model('Message', new mongoose.Schema({
  senderId: { type: ObjectId, ref: 'User', required: true },
  receiverId: { type: ObjectId, ref: 'User', required: true },
  read: { type: Boolean, default: false },
  deletedFor: [{ type: ObjectId }],
  hasImage: { type: Boolean, default: false },
  image: { mime: String, data: Buffer },
  deleted: { type: Boolean, default: false },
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
  senderName: String,
  type: { type: String, default: 'text' },
  data: mongoose.Schema.Types.Mixed,
  message: { type: String, required: true }
}, { timestamps: true }));

const Post = mongoose.model('Post', new mongoose.Schema({
  creatorId: { type: ObjectId, ref: 'User', required: true },
  creatorName: String,
  hasPhoto: Boolean,
  photo: { mime: String, data: Buffer },
  content: { type: String, required: true },
  mediaUrl: String,
  likes: [String],
  comments: [{ userName: String, text: String }]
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
    isAdmin: { type: Boolean, default: false },
    badgeRequests: [{ _id: false, key: String, status: String }],
  if (!u || !u.isAdmin) return res.status(403).json({ error: 'Admin only' });
  next();
}

const pub = (u) => ({ _id: u._id, name: u.displayName || 'Traveler', hasPhoto: !!u.hasPhoto });
const me = (u) => ({ _id: u._id, email: u.email, name: u.displayName || 'Traveler', bio: u.bio || '', hasPhoto: !!u.hasPhoto, isAdmin: u.isAdmin,
  dest: u.dest || '', budget: u.budget || '', state: u.state || '', city: u.city || '', paused: !!u.paused });
async function nameOf(id) { const u = await User.findById(id, 'displayName'); return (u && u.displayName) || 'Traveler'; }
const findByEmail = (e) => User.findOne({ email: { $regex: '^' + String(e || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', $options: 'i' } });

function parseImage(dataUrl, maxBytes) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  return buf.length <= maxBytes ? { mime: m[1], buf } : null;
}

// Email via Brevo HTTPS API (Render free blocks SMTP ports)
async function sendEmail(to, subject, html) {
  const { BREVO_API_KEY, EMAIL_FROM } = process.env;
  if (!BREVO_API_KEY || !EMAIL_FROM) throw new Error('BREVO_API_KEY / EMAIL_FROM not set');
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: { name: 'ROMLY', email: EMAIL_FROM }, to: [{ email: to }], subject, htmlContent: html })
  });
  if (!r.ok) throw new Error('Brevo ' + r.status + ' ' + (await r.text()));
}
async function issueOtp(user, purpose) {
  const code = String(crypto.randomInt(100000, 1000000));
  user.otp = { hash: await bcrypt.hash(code, 8), expires: new Date(Date.now() + 10 * 60 * 1000), attempts: 0, purpose, sentAt: new Date() };
  await user.save();
  const what = purpose === 'reset' ? 'reset your password' : 'verify your email';
  await sendEmail(user.email, `Your ROMLY code: ${code}`,
    `<p>Use this code to ${what}:</p><h2 style="letter-spacing:4px">${code}</h2><p>It expires in 10 minutes. If you did not request it, ignore this email.</p>`);
}
async function checkOtp(user, code, purpose) {
  const o = user.otp;
  if (!o || !o.hash || o.purpose !== purpose || o.expires < new Date() || o.attempts >= 5) return false;
  o.attempts++;
  const ok = await bcrypt.compare(String(code || '').trim(), o.hash);
  if (!ok) await user.save();
  return ok;
}
const canResend = (u) => !u.otp || !u.otp.sentAt || Date.now() - u.otp.sentAt > 60000;
async function migrateNames() {
  const users = await User.find({ displayName: { $exists: false } }, 'email username');
  for (const u of users) {
    const local = u.email.split('@')[0];
    await User.updateOne({ _id: u._id }, { displayName: u.username && u.username !== local ? u.username : 'Traveler' });
  }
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
app.get('/', (req, res) => res.send('ROMLY Startup API is Live!'));

// ---------- Auth ----------
const rl = new Map();
const limit = (max) => (req, res, next) => {
  const k = req.ip + req.path, now = Date.now(), e = rl.get(k) || { n: 0, t: now };
  if (now - e.t > 15 * 60 * 1000) { e.n = 0; e.t = now; }
  if (++e.n > max) return res.status(429).json({ success: false, message: 'Too many attempts, try again in a few minutes' });
  rl.set(k, e); next();
};

app.post('/api/auth/signup', limit(10), async (req, res) => {
  try {
    const em = String(req.body.email || '').trim().toLowerCase();
    const nm = String(req.body.name || '').trim().slice(0, 40);
    const password = req.body.password;
    if (!/^\S+@\S+\.\S+$/.test(em) || !nm || !password || password.length < 8) {
      return res.status(400).json({ success: false, message: 'Name, a valid email and a password of 8+ characters are required' });
    }
    let user = await findByEmail(em);
    if (user && user.emailVerified !== false) return res.status(400).json({ success: false, message: 'User already exists' });
    const hash = await bcrypt.hash(password, 10);
    if (user) { user.password = hash; user.displayName = nm; }
    else user = new User({ email: em, username: nm, displayName: nm, password: hash, emailVerified: false });
    await issueOtp(user, 'verify');
    res.status(201).json({ success: true, needsVerification: true, email: em, message: 'Verification code sent to your email' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Could not send the verification email. Please try again.' });
  }
});

app.post('/api/auth/verify-otp', limit(20), async (req, res) => {
  try {
    const user = await findByEmail(req.body.email);
    if (!user || !(await checkOtp(user, req.body.code, 'verify'))) {
      return res.status(400).json({ success: false, message: 'Invalid or expired code' });
    }
    user.emailVerified = true; user.otp = undefined; await user.save();
    res.json({ success: true, message: 'Email verified', token: signToken(user), user: me(user) });
  } catch (err) { console.error(err); res.status(500).json({ success: false, message: 'Verification failed' }); }
});

app.post('/api/auth/resend-otp', limit(10), async (req, res) => {
  try {
    const user = await findByEmail(req.body.email);
    if (user && user.emailVerified === false && canResend(user)) await issueOtp(user, 'verify');
  } catch (err) { console.error(err); }
  res.json({ success: true, message: 'If the account exists, a new code was sent' });
});

app.post('/api/auth/login', limit(20), async (req, res) => {
  try {
    const user = await findByEmail(req.body.email);
    if (!user || !(await bcrypt.compare(req.body.password || '', user.password))) {
      return res.status(400).json({ success: false, message: 'Invalid email or password' });
    }
    if (user.emailVerified === false) {
      return res.status(403).json({ success: false, needsVerification: true, email: user.email, message: 'Please verify your email first' });
    }
    if (user.paused) { user.paused = false; await User.updateOne({ _id: user._id }, { paused: false }); } // coming back ends a profile break
    res.json({ success: true, message: 'Login successful', token: signToken(user), user: me(user) });
  } catch (err) { console.error(err); res.status(500).json({ success: false, message: 'Login failed' }); }
});

app.post('/api/auth/forgot', limit(10), async (req, res) => {
  try {
    const user = await findByEmail(req.body.email);
    if (user && user.emailVerified !== false && canResend(user)) await issueOtp(user, 'reset');
  } catch (err) { console.error(err); }
  res.json({ success: true, message: 'If this email is registered, a reset code has been sent' });
});

app.post('/api/auth/reset', limit(10), async (req, res) => {
  try {
    const { code, newPassword } = req.body;
    if (!newPassword || newPassword.length < 8) return res.status(400).json({ success: false, message: 'Password must be 8+ characters' });
    const user = await findByEmail(req.body.email);
    if (!user || !(await checkOtp(user, code, 'reset'))) return res.status(400).json({ success: false, message: 'Invalid or expired code' });
    user.password = await bcrypt.hash(newPassword, 10); user.otp = undefined; await user.save();
    res.json({ success: true, message: 'Password updated. Please log in.' });
  } catch (err) { console.error(err); res.status(500).json({ success: false, message: 'Could not reset password' }); }
});

// ---------- Profile & people (no emails are ever returned for other users) ----------
app.get('/api/me', auth, async (req, res) => {
  try {
    const u = await User.findById(req.userId);
    if (!u) return res.status(404).json({ error: 'User not found' });
    res.json(me(u));
  } catch (err) { serverError(res, 'Could not load profile')(err); }
});

app.put('/api/me', auth, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 40);
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const upd = { displayName: name, bio: String(req.body.bio || '').slice(0, 200) };
    for (const k of ['dest', 'budget', 'state', 'city']) if (typeof req.body[k] === 'string') upd[k] = req.body[k].trim().slice(0, 80);
    if (typeof req.body.paused === 'boolean') upd.paused = req.body.paused;
    const u = await User.findByIdAndUpdate(req.userId, upd, { new: true });
    res.json(me(u));
  } catch (err) { serverError(res, 'Could not update profile')(err); }
});

app.put('/api/me/photo', auth, async (req, res) => {
  try {
    const img = parseImage(req.body.image, 200 * 1024);
    if (!img) return res.status(400).json({ error: 'Photo must be JPG, PNG or WEBP under 200 KB' });
    await User.updateOne({ _id: req.userId }, { hasPhoto: true, photo: { mime: img.mime, data: img.buf } });
    res.json({ message: 'Photo updated' });
  } catch (err) { serverError(res, 'Could not save photo')(err); }
});

app.get('/api/photo/:id', async (req, res) => {
  try {
    const u = await User.findById(req.params.id, 'photo');
    if (!u || !u.photo || !u.photo.data) return res.status(404).end();
    res.set({ 'Content-Type': u.photo.mime, 'Cache-Control': 'public, max-age=300', 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.send(u.photo.data);
  } catch { res.status(404).end(); }
});

app.get('/api/users', auth, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json([]);
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const users = await User.find({ displayName: rx, _id: { $ne: req.userId } }, 'displayName hasPhoto').limit(20);
    res.json(users.map(pub));
  } catch (err) { serverError(res, 'Search failed')(err); }
});

app.get('/api/users/:id', auth, async (req, res) => {
  try {
    const u = await User.findById(req.params.id, 'displayName bio hasPhoto');
    if (!u) return res.status(404).json({ error: 'User not found' });
    res.json({ ...pub(u), bio: u.bio || '', trips: await Trip.countDocuments({ creatorId: u._id }) });
  } catch (err) { serverError(res, 'Could not load profile')(err); }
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
    await User.updateOne({ _id: req.userId }, { $pull: { hiddenRooms: trip.destination.toLowerCase().trim() } }); // posting a trip brings its room back
    res.status(201).json(trip);
  } catch (err) { serverError(res, 'Could not create trip')(err); }
});

app.get('/api/trips', auth, async (req, res) => {
  try {
    const trips = await Trip.find().sort({ createdAt: -1 }).limit(50).populate('creatorId', 'displayName hasPhoto paused');
    res.json(trips.filter(t => t.creatorId && !t.creatorId.paused).map(t => {
      const o = t.toObject(); o.creator = pub(t.creatorId); o.creatorId = t.creatorId._id; delete o.joinRequests; return o;
    }));
  } catch (err) { serverError(res, 'Could not load trips')(err); }
});

app.post('/api/trips/:id/join', auth, async (req, res) => {
  try {
    const trip = await Trip.findById(req.params.id);
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    if (String(trip.creatorId) === String(req.userId)) {
      return res.status(400).json({ error: 'You cannot join your own trip' });
    }
    if (await isBlocked(req.userId, trip.creatorId)) return res.status(403).json({ error: 'You cannot join this trip' });
    const exists = await JoinRequest.findOne({ tripId: trip._id, requesterId: req.userId });
    if (exists) return res.json({ message: `You already sent a request (${exists.status})` });
    await JoinRequest.create({ tripId: trip._id, requesterId: req.userId, ownerId: trip.creatorId });
    await notify(trip.creatorId, 'join_request', `${await nameOf(req.userId)} wants to join your ${trip.destination} trip`);
    res.json({ message: 'Join request sent!' });
  } catch (err) { serverError(res, 'Could not send join request')(err); }
});

// ---------- Matching ----------
app.get('/api/users/matches/all', auth, async (req, res) => {
  try {
    const mine = await Trip.find({ creatorId: req.userId });
    if (!mine.length) return res.json([]);
    const others = await Trip.find({ creatorId: { $ne: req.userId } })
      .populate('creatorId', 'displayName hasPhoto reputationScore');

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
          user: { ...pub(o.creatorId), reputationScore: o.creatorId.reputationScore },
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
      ],
      deletedFor: { $ne: req.userId }
    }).sort({ createdAt: -1 }).limit(200).select('-image');
    await Message.updateMany({ senderId: other, receiverId: req.userId, read: false }, { read: true });
    res.json(msgs.reverse());
  } catch (err) { serverError(res, 'Could not load conversation')(err); }
});

// ---------- Group rooms ----------
const DEFAULT_ROOMS = ['goa', 'manali', 'kerala', 'himachal'];

// ---------- Withdraw a join request ----------
app.delete('/api/requests/:id', auth, async (req, res) => {
  try {
    const r = await JoinRequest.findOne({ _id: req.params.id, requesterId: req.userId }).populate('tripId', 'destination');
    if (!r) return res.status(404).json({ error: 'Request not found' });
    if (r.status !== 'pending') return res.status(400).json({ error: 'Only pending requests can be withdrawn' });
    await JoinRequest.deleteOne({ _id: r._id });
    if (r.tripId) await notify(r.ownerId, 'request_withdrawn', `${await nameOf(req.userId)} withdrew the request to join your ${r.tripId.destination} trip`);
    res.json({ message: 'Request withdrawn' });
  } catch (err) { serverError(res, 'Could not withdraw request')(err); }
});

// ---------- Remove a trip room from MY list (rooms are shared, so nobody's chat history is erased) ----------
app.delete('/api/rooms/:destination', auth, async (req, res) => {
  try {
    const dest = String(req.params.destination || '').toLowerCase().trim();
    if (!dest) return res.status(400).json({ error: 'Invalid room' });
    await User.updateOne({ _id: req.userId }, { $addToSet: { hiddenRooms: dest } });
    res.json({ message: 'Room removed from your list' });
  } catch (err) { serverError(res, 'Could not remove room')(err); }
});

// ---------- Photos in chat ----------
app.post('/api/messages/photo', auth, limit(30), async (req, res) => {
  try {
    const { receiverId } = req.body || {};
    if (!mongoose.isValidObjectId(receiverId)) return res.status(400).json({ error: 'Invalid user' });
    const img = parseImage(req.body.image, 400 * 1024);
    if (!img) return res.status(400).json({ error: 'Photo must be a JPG, PNG or WebP under 400 KB' });
    const receiver = await User.findById(receiverId, 'blockedUsers');
    if (!receiver) return res.status(404).json({ error: 'User not found' });
    if (receiver.blockedUsers.some(id => String(id) === String(req.userId))) return res.status(403).json({ error: 'You cannot message this user' });
    const saved = await Message.create({ senderId: req.userId, receiverId, message: '\uD83D\uDCF7 Photo', hasImage: true, image: { mime: img.mime, data: img.buf } });
    const out = saved.toObject(); delete out.image;
    io.to(`user:${receiverId}`).emit('receive_direct_message', out);
    res.json(out);
  } catch (err) { serverError(res, 'Could not send photo')(err); }
});

app.get('/api/message-photo/:id', auth, async (req, res) => {
  try {
    const m = await Message.findById(req.params.id);
    const me2 = String(req.userId);
    if (!m || !m.hasImage || !m.image || !m.image.data || (String(m.senderId) !== me2 && String(m.receiverId) !== me2) || (m.deletedFor || []).some(x => String(x) === me2)) {
      return res.status(404).json({ error: 'Photo not found' });
    }
    res.set('Content-Type', m.image.mime); res.set('Cache-Control', 'private, max-age=86400'); res.send(m.image.data);
  } catch (err) { serverError(res, 'Could not load photo')(err); }
});

// ---------- Saved shortlist ----------
app.get('/api/saved', auth, async (req, res) => {
  try {
    const u = await User.findById(req.userId, 'savedUsers');
    res.json({ ids: ((u && u.savedUsers) || []).map(String) });
  } catch (err) { serverError(res, 'Could not load saved list')(err); }
});
app.post('/api/saved/:id', auth, async (req, res) => {
  try {
    if (String(req.params.id) === String(req.userId)) return res.status(400).json({ error: 'You cannot save yourself' });
    if (!(await User.exists({ _id: req.params.id }))) return res.status(404).json({ error: 'User not found' });
    const u = await User.findById(req.userId, 'savedUsers');
    const has = (u.savedUsers || []).some(x => String(x) === String(req.params.id));
    await User.updateOne({ _id: req.userId }, has ? { $pull: { savedUsers: req.params.id } } : { $addToSet: { savedUsers: req.params.id } });
    res.json({ saved: !has });
  } catch (err) { serverError(res, 'Could not update saved list')(err); }
});

// ---------- Delete my account (removes my data) ----------
app.delete('/api/me', auth, async (req, res) => {
  try {
    const id = req.userId;
    const myTrips = await Trip.find({ creatorId: id }, '_id');
    await Promise.all([
      JoinRequest.deleteMany({ $or: [{ requesterId: id }, { ownerId: id }, { tripId: { $in: myTrips.map(t => t._id) } }] }),
      Trip.deleteMany({ creatorId: id }),
      Message.deleteMany({ $or: [{ senderId: id }, { receiverId: id }] }),
      GroupMessage.deleteMany({ senderId: id }),
      Notification.deleteMany({ userId: id }),
      Review.deleteMany({ $or: [{ reviewerId: id }, { targetId: id }] }),
      Post.deleteMany({ creatorId: id }),
      User.updateMany({}, { $pull: { savedUsers: id, blockedUsers: id } })
    ]);
    await User.deleteOne({ _id: id });
    res.json({ message: 'Account deleted' });
  } catch (err) { serverError(res, 'Could not delete account')(err); }
});

// ---------- Delete chat / message ----------
// scope=me hides it for you only. scope=everyone hides the whole chat for both people,
// or (for one message) replaces YOUR OWN message with "This message was deleted".
app.delete('/api/messages/conversation/:id', auth, async (req, res) => {
  try {
    const other = req.params.id, scope = req.query.scope === 'everyone' ? 'everyone' : 'me';
    const who = scope === 'everyone' ? [req.userId, other] : [req.userId];
    await Message.updateMany({ $or: [
      { senderId: req.userId, receiverId: other }, { senderId: other, receiverId: req.userId }] },
      { $addToSet: { deletedFor: { $each: who } } });
    res.json({ message: 'Chat deleted' });
  } catch (err) { serverError(res, 'Could not delete chat')(err); }
});

app.delete('/api/messages/:id', auth, async (req, res) => {
  try {
    const m = await Message.findById(req.params.id);
    const me = String(req.userId);
    if (!m || (String(m.senderId) !== me && String(m.receiverId) !== me)) return res.status(404).json({ error: 'Message not found' });
    if (req.query.scope === 'everyone') {
      if (String(m.senderId) !== me) return res.status(403).json({ error: 'You can only delete your own messages for everyone' });
      m.deleted = true; m.hasImage = false; m.set('image', undefined); m.message = 'This message was deleted'; await m.save();
    } else {
      await Message.updateOne({ _id: m._id }, { $addToSet: { deletedFor: req.userId } });
    }
    res.json({ message: 'Message deleted' });
  } catch (err) { serverError(res, 'Could not delete message')(err); }
});

app.get('/api/rooms', auth, async (req, res) => {
  try {
    const [dests, meDoc] = await Promise.all([Trip.distinct('destination'), User.findById(req.userId, 'hiddenRooms')]);
    const hidden = new Set((meDoc && meDoc.hiddenRooms) || []);
    const set = new Set([...DEFAULT_ROOMS, ...dests.map(d => d.toLowerCase().trim())].filter(d => !hidden.has(d)));
    res.json([...set].map(d => ({
      destination: d,
      name: `${d.charAt(0).toUpperCase()}${d.slice(1)} Trip Room`
    })));
  } catch (err) { serverError(res, 'Could not load rooms')(err); }
});

app.get('/api/rooms/:destination/history', auth, async (req, res) => {
  try {
    const dest = req.params.destination.toLowerCase().trim();
        if (!(await GroupMessage.exists({ destination: dest, senderId: req.userId }))) return res.status(403).json({ error: 'Join the room first' });
    const msgs = await GroupMessage.find({ destination: dest }).sort({ createdAt: -1 }).limit(100);
    res.json(msgs.reverse());
  } catch (err) { serverError(res, 'Could not load room history')(err); }
});

// ---------- Feed ----------
app.get('/api/feed', auth, async (req, res) => {
  try {
    const posts = await Post.find().select('-photo').sort({ createdAt: -1 }).limit(50).populate('creatorId', 'displayName hasPhoto');
    res.json(posts.filter(p => p.creatorId).map(p => ({
      _id: p._id, creator: pub(p.creatorId), content: p.content, hasPhoto: !!p.hasPhoto, likes: p.likes,
      comments: p.comments.map(c => ({ name: c.userName || 'Traveler', text: c.text })), createdAt: p.createdAt
    })));
  } catch (err) { serverError(res, 'Could not load feed')(err); }
});

app.get('/api/post-photo/:id', async (req, res) => {
  try {
    const p = await Post.findById(req.params.id, 'photo');
    if (!p || !p.photo || !p.photo.data) return res.status(404).end();
    res.set({ 'Content-Type': p.photo.mime, 'Cache-Control': 'public, max-age=3600', 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.send(p.photo.data);
  } catch { res.status(404).end(); }
});

app.post('/api/feed', auth, async (req, res) => {
  try {
    const content = String(req.body.content || '').trim().slice(0, 2000);
    const img = req.body.image ? parseImage(req.body.image, 400 * 1024) : null;
    if (req.body.image && !img) return res.status(400).json({ error: 'Photo must be JPG, PNG or WEBP under 400 KB' });
    if (!content && !img) return res.status(400).json({ error: 'Write something or add a photo' });
    await Post.create({
      creatorId: req.userId, creatorName: await nameOf(req.userId), content: content || ' ',
      hasPhoto: !!img, photo: img ? { mime: img.mime, data: img.buf } : undefined
    });
    res.status(201).json({ message: 'Posted' });
  } catch (err) { serverError(res, 'Could not publish post')(err); }
});

app.post('/api/feed/:id/like', auth, async (req, res) => {
  try {
    const post = await Post.findById(req.params.id).select('-photo');
    if (!post) return res.status(404).json({ error: 'Post not found' });
    const uid = String(req.userId), i = post.likes.indexOf(uid);
    if (i >= 0) post.likes.splice(i, 1); else post.likes.push(uid);
    await post.save();
    res.json({ likes: post.likes.length });
  } catch (err) { serverError(res, 'Could not like post')(err); }
});

app.post('/api/feed/:id/comment', auth, async (req, res) => {
  try {
    const text = String(req.body.text || '').trim().slice(0, 500);
    if (!text) return res.status(400).json({ error: 'Comment is empty' });
    const post = await Post.findById(req.params.id).select('-photo');
    if (!post) return res.status(404).json({ error: 'Post not found' });
    post.comments.push({ userName: await nameOf(req.userId), text });
    await post.save();
    res.status(201).json({ message: 'Comment added' });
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
// SOS is just a tel:112 button on the client. Nothing is stored here.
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
// ---------- Travellers + blocking ----------
const isBlocked = async (a, b) => !!(await User.exists({ $or: [
  { _id: a, blockedUsers: b }, { _id: b, blockedUsers: a }] }));

app.get('/api/travellers', auth, async (req, res) => {
  try {
    const mine = await User.findById(req.userId, 'blockedUsers');
    const users = await User.find({
      _id: { $ne: req.userId, $nin: (mine && mine.blockedUsers) || [] },
      blockedUsers: { $ne: req.userId },
      emailVerified: { $ne: false },
      paused: { $ne: true }
    }, 'displayName hasPhoto bio dest budget').sort({ _id: -1 }).limit(30);
    res.json(users.map(u => ({ ...pub(u), bio: u.bio || '', dest: u.dest || '', budget: u.budget || '' })));
  } catch (err) { serverError(res, 'Could not load travellers')(err); }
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
    const msgs = await Message.find({ $or: [{ senderId: me }, { receiverId: me }], deletedFor: { $ne: me } }).sort({ createdAt: -1 }).limit(500).select('-image');
    const convs = new Map();
    for (const m of msgs) {
      const other = String(m.senderId) === me ? String(m.receiverId) : String(m.senderId);
      if (!convs.has(other)) convs.set(other, { userId: other, lastMessage: m.message, lastAt: m.createdAt, unread: 0 });
      if (String(m.receiverId) === me && m.read === false) convs.get(other).unread++;
    }
    const users = await User.find({ _id: { $in: [...convs.keys()] } }, 'displayName hasPhoto');
    const byId = Object.fromEntries(users.map(u => [String(u._id), pub(u)]));
    res.json([...convs.values()].filter(c => byId[c.userId]).map(c => ({ ...c, name: byId[c.userId].name, hasPhoto: byId[c.userId].hasPhoto })));
  } catch (err) { serverError(res, 'Could not load inbox')(err); }
});

app.get('/api/requests', auth, async (req, res) => {
  try {
    const incoming = await JoinRequest.find({ ownerId: req.userId }).sort({ createdAt: -1 }).limit(50)
      .populate('requesterId', 'displayName hasPhoto').populate('tripId', 'destination');
    const sent = await JoinRequest.find({ requesterId: req.userId }).sort({ createdAt: -1 }).limit(50)
      .populate('ownerId', 'displayName hasPhoto').populate('tripId', 'destination');
    const shape = (r) => ({ _id: r._id, status: r.status, createdAt: r.createdAt, trip: { destination: r.tripId.destination },
      requester: r.requesterId && pub(r.requesterId), owner: r.ownerId && pub(r.ownerId) });
    res.json({
      incoming: incoming.filter(r => r.requesterId && r.tripId).map(shape),
      sent: sent.filter(r => r.ownerId && r.tripId).map(shape)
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
      `${await nameOf(req.userId)} ${r.status} your request to join the ${r.tripId.destination} trip`);
    res.json({ message: `Request ${r.status}` });
  } catch (err) { serverError(res, 'Could not answer request')(err); }
});

// ---------- Reviews & Badges ----------
const reviewSchema = new mongoose.Schema({
  reviewerId: { type: ObjectId, ref: 'User', required: true },
  targetId: { type: ObjectId, ref: 'User', required: true, index: true },
  destination: { type: String, default: '' },
  rating: { type: Number, min: 1, max: 5, required: true },
  text: { type: String, default: '', maxlength: 500 }
}, { timestamps: true });
reviewSchema.index({ reviewerId: 1, targetId: 1 }, { unique: true });  // one review per pair
const Review = mongoose.model('Review', reviewSchema);

// Trips a person has hosted or been accepted into
async function tripCount(userId) {
  const [hosted, joined] = await Promise.all([
    Trip.countDocuments({ creatorId: userId }),
    JoinRequest.countDocuments({ requesterId: userId, status: 'accepted' })
  ]);
  return hosted + joined;
}

// Badge ladder. Edit the numbers here to change when badges unlock.
const TRIP_TIERS = [
  { key: 'first', name: 'First Trip', need: 1, desc: 'Hosted or joined your first trip.' },
  { key: 'explorer', name: 'Explorer', need: 3, desc: '3 trips done. Shows an Explorer tag on your profile.' },
  { key: 'silver', name: 'Silver Traveller', need: 10, desc: '10 trips done. A seasoned travel buddy.' },
  { key: 'gold', name: 'Gold Nomad', need: 15, desc: '15 trips done. Top tier of the ladder.' }
];

async function buildBadges(userId) {
  const [trips, user, agg] = await Promise.all([
    tripCount(userId),
    User.findById(userId, 'emailVerified isVerified'),
    Review.aggregate([{ $match: { targetId: new mongoose.Types.ObjectId(String(userId)) } },
      { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } }])
  ]);
  const avg = agg[0] ? agg[0].avg : 0, count = agg[0] ? agg[0].count : 0;
  const badges = TRIP_TIERS.map(t => ({ key: t.key, name: t.name, desc: t.desc, unlocked: trips >= t.need, have: Math.min(trips, t.need), need: t.need }));
  badges.push({ key: 'trusted', name: 'Trusted Traveller', desc: '3+ reviews with an average of 4.5 or more.', unlocked: count >= 3 && avg >= 4.5, have: Math.min(count, 3), need: 3 });
  badges.push({ key: 'verified', name: 'Verified', desc: 'Email verified (or approved by admin).', unlocked: !!(user && (user.emailVerified || user.isVerified)), have: 0, need: 0 });
  const reached = TRIP_TIERS.filter(t => trips >= t.need);
  const next = TRIP_TIERS.find(t => trips < t.need) || null;
  return { trips, tier: reached.length ? reached[reached.length - 1].name : 'New Traveller',
    next: next ? { name: next.name, tripsToGo: next.need - trips } : null,
    rating: { avg: Math.round(avg * 10) / 10, count }, badges };
}

app.get('/api/badges/:id', auth, async (req, res) => {
  try { res.json(await buildBadges(req.params.id)); }
  catch (err) { serverError(res, 'Could not load badges')(err); }
});
const Review = mongoose.model('Review', reviewSchema);

require('./badges.cjs')(app, { auth, adminOnly, limit, mongoose, User, Trip, JoinRequest, Review, notify });

app.get('/api/reviews/:id', auth, async (req, res) => {
  try {
    const list = await Review.find({ targetId: req.params.id }).sort({ createdAt: -1 }).limit(30)
      .populate('reviewerId', 'displayName hasPhoto');
    const reviews = list.filter(r => r.reviewerId).map(r => ({ _id: r._id, reviewer: pub(r.reviewerId),
      destination: r.destination, rating: r.rating, text: r.text, createdAt: r.createdAt }));
    const avg = reviews.length ? reviews.reduce((s, r) => s + r.rating, 0) / reviews.length : 0;
    res.json({ avg: Math.round(avg * 10) / 10, count: reviews.length, reviews });
  } catch (err) { serverError(res, 'Could not load reviews')(err); }
});

// You can only review someone you actually travelled with (an accepted join request between you two)
app.post('/api/reviews', auth, limit(30), async (req, res) => {
  try {
    const { userId, text } = req.body || {};
    const rating = Math.round(Number(req.body && req.body.rating));
    if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ error: 'Invalid user' });
    if (String(userId) === String(req.userId)) return res.status(400).json({ error: 'You cannot review yourself' });
    if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Pick a rating from 1 to 5 stars' });
    const jr = await JoinRequest.findOne({ status: 'accepted', $or: [
      { requesterId: req.userId, ownerId: userId }, { requesterId: userId, ownerId: req.userId }] })
      .sort({ updatedAt: -1 }).populate('tripId', 'destination');
    if (!jr) return res.status(403).json({ error: 'You can review someone after you have an accepted trip together' });
    const clean = String(text || '').trim().slice(0, 500);
    await Review.findOneAndUpdate({ reviewerId: req.userId, targetId: userId },
      { rating, text: clean, destination: (jr.tripId && jr.tripId.destination) || '' },
      { upsert: true, new: true, setDefaultsOnInsert: true });
    await notify(userId, 'review', `${await nameOf(req.userId)} rated you ${rating}★`);
    res.json({ message: 'Review saved. Thanks!' });
  } catch (err) { serverError(res, 'Could not save review')(err); }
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
require('./rooms.cjs')(app, io, { auth, User, Trip, GroupMessage });
app.use((req, res) => res.status(404).json({ error: 'Route not found' }));

// ---------- Socket.io ----------
// The client sends its JWT in the handshake; we trust the token, never a client-supplied userId.
io.use(async (socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth && socket.handshake.auth.token, JWT_SECRET);
    socket.userId = String(payload.userId);
    socket.userName = await nameOf(payload.userId);
    next();
  } catch {
    next(new Error('unauthorized'));
  }
});

io.on('connection', (socket) => {
  socket.join(`user:${socket.userId}`);

  socket.on('register_user', () => {}); // kept so the existing client emit is harmless
  socket.on('join_destination_room', async ({ destination } = {}) => {
    try {
      const dest = String(destination || '').toLowerCase().trim();
      if (dest && await GroupMessage.exists({ destination: dest, senderId: socket.userId })) socket.join(`dest:${dest}`);
    } catch (err) { console.error(err); }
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
      // NEW: blocking works both ways
      if (await isBlocked(socket.userId, receiverId)) {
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
          if (!(await GroupMessage.exists({ destination: dest, senderId: socket.userId }))) return socket.emit('error_message', { message: 'Join the room first' });
    try {
      const dest = String(destination || '').toLowerCase().trim();
      const text = String(message || '').trim().slice(0, 2000);
      if (!dest || !text) return;
      socket.join(`dest:${dest}`);
      const saved = await GroupMessage.create({
        destination: dest,
        senderId: socket.userId,
        senderName: socket.userName,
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
  .then(async () => {
    console.log('✅ Connected to MongoDB Atlas');
    await migrateNames();
    server.listen(PORT, '0.0.0.0', () => console.log(`🚀 Server running on port ${PORT}`));
  })
  .catch(err => {
    console.error('❌ Database Error:', err.message);
    process.exit(1);
  });
