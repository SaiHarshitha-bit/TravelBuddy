// Badges: completed trips, badge requests, admin approval
module.exports = (app, { auth, adminOnly, limit, mongoose, User, Trip, JoinRequest, Review, notify }) => {
  const TIERS = [
    ['first', 'First Trip', 1, 'Complete your first trip.'],
    ['explorer', 'Explorer', 3, 'Complete 3 trips.'],
    ['silver', 'Silver Traveller', 10, 'Complete 10 trips.'],
    ['gold', 'Gold Nomad', 15, 'Complete 15 trips.']
  ].map(([key, name, need, desc]) => ({ key, name, need, desc }));
  const fail = (res) => (e) => { console.error(e); res.status(500).json({ error: 'Badge action failed' }); };
  const early = { $expr: { $lt: ['$createdAt', '$travelDates.start'] } };
  const tripCount = (id) => Trip.countDocuments({ status: 'completed', confirmedBy: id, 'travelDates.end': { $lt: new Date() }, ...early });

  async function build(id) {
    const [trips, u, reviews] = await Promise.all([
      tripCount(id), User.findById(id, 'emailVerified isVerified badgeRequests'), Review.find({ targetId: id }, 'rating')
    ]);
    const count = reviews.length, avg = count ? reviews.reduce((s, r) => s + r.rating, 0) / count : 0;
    const mine = Object.fromEntries(((u && u.badgeRequests) || []).map(b => [b.key, b.status]));
    const make = (t, have, eligible) => ({ key: t.key, name: t.name, desc: t.desc, need: t.need, have: Math.min(have, t.need), eligible,
      status: mine[t.key] || '', unlocked: mine[t.key] === 'approved' });
    const badges = TIERS.map(t => make(t, trips, trips >= t.need));
    badges.push(make({ key: 'trusted', name: 'Trusted Traveller', need: 3, desc: '3+ reviews with an average of 4.5 or more.' }, count, count >= 3 && avg >= 4.5));
    const verified = !!(u && (u.emailVerified || u.isVerified));
    badges.push({ key: 'verified', name: 'Verified', need: 0, have: 0, desc: 'Email verified.', eligible: verified, status: '', unlocked: verified });
    const got = badges.filter(b => b.unlocked && TIERS.some(t => t.key === b.key));
    const next = TIERS.find(t => trips < t.need);
    return { trips, tier: got.length ? got[got.length - 1].name : 'New Traveller',
      next: next ? { name: next.name, tripsToGo: next.need - trips } : null,
      rating: { avg: Math.round(avg * 10) / 10, count }, badges };
  }

  const myTripIds = async (id) => {
    const rs = await JoinRequest.find({ status: 'accepted', $or: [{ requesterId: id }, { ownerId: id }] }, 'tripId');
    return rs.map(r => r.tripId);
  };

  app.get('/api/trips/to-confirm', auth, async (req, res) => {
    try {
      const list = await Trip.find({ _id: { $in: await myTripIds(req.userId) }, confirmedBy: { $ne: req.userId },
        'travelDates.end': { $lt: new Date() }, ...early }, 'destination travelDates');
      res.json(list.map(t => ({ _id: t._id, destination: t.destination, end: t.travelDates.end })));
    } catch (e) { fail(res)(e); }
  });

  app.post('/api/trips/:id/complete', auth, async (req, res) => {
    try {
      const ids = (await myTripIds(req.userId)).map(String);
      const t = ids.includes(req.params.id) && await Trip.findOneAndUpdate(
        { _id: req.params.id, 'travelDates.end': { $lt: new Date() }, ...early },
        { $addToSet: { confirmedBy: req.userId } }, { new: true });
      if (!t) return res.status(400).json({ error: 'This trip cannot be confirmed' });
      if (t.confirmedBy.length >= 2) await Trip.updateOne({ _id: t._id }, { status: 'completed' });
      res.json({ message: 'Trip confirmed' });
    } catch (e) { fail(res)(e); }
  });

  app.get('/api/admin/badges/pending', auth, adminOnly, async (req, res) => {
    try {
      const users = await User.find({ 'badgeRequests.status': 'pending' }, 'displayName badgeRequests').limit(100);
      const out = [];
      for (const u of users) {
        const b = await build(u._id);
        for (const r of u.badgeRequests.filter(x => x.status === 'pending')) {
          const info = b.badges.find(x => x.key === r.key);
          if (info) out.push({ userId: u._id, user: u.displayName || 'Traveler', key: r.key, badge: info.name, trips: b.trips, eligible: info.eligible });
        }
      }
      res.json(out);
    } catch (e) { fail(res)(e); }
  });

  app.post('/api/admin/badges/:userId/:badgeName/:action', auth, adminOnly, async (req, res) => {
    try {
      const { userId, badgeName, action } = req.params;
      if (!mongoose.isValidObjectId(userId) || !['approve', 'reject'].includes(action)) return res.status(400).json({ error: 'Invalid request' });
      if (action === 'approve' && !((await build(userId)).badges.find(b => b.key === badgeName) || {}).eligible) return res.status(400).json({ error: 'User is not eligible' });
      const r = await User.updateOne({ _id: userId, badgeRequests: { $elemMatch: { key: badgeName, status: 'pending' } } },
        { $set: { 'badgeRequests.$.status': action === 'approve' ? 'approved' : 'rejected' } });
      if (!r.modifiedCount) return res.status(404).json({ error: 'No pending request' });
      await notify(userId, 'badge', `Your ${badgeName} badge request was ${action === 'approve' ? 'approved' : 'rejected'}`);
      res.json({ message: 'Done' });
    } catch (e) { fail(res)(e); }
  });

  app.post('/api/badges/request', auth, limit(20), async (req, res) => {
    try {
      const key = String(req.body.badgeName || '');
      const b = (await build(req.userId)).badges.find(x => x.key === key && key !== 'verified');
      if (!b || !b.eligible) return res.status(400).json({ error: 'You are not eligible for this badge yet' });
      if (b.status === 'pending' || b.status === 'approved') return res.json({ message: 'Already requested' });
      await User.updateOne({ _id: req.userId }, { $pull: { badgeRequests: { key } } });
      await User.updateOne({ _id: req.userId }, { $push: { badgeRequests: { key, status: 'pending' } } });
      res.json({ message: 'Request sent' });
    } catch (e) { fail(res)(e); }
  });

  app.get('/api/badges/:id', auth, async (req, res) => {
    try { res.json(await build(req.params.id)); } catch (e) { fail(res)(e); }
  });
};
