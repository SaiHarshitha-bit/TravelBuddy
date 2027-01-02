// Trip Room group features: info, join notice, expense, poll, checklist, meetup
module.exports = (app, io, { auth, User, Trip, GroupMessage }) => {
  const room = (d) => String(d || '').toLowerCase().trim();
  const clean = (v, n = 80) => String(v || '').trim().slice(0, n);
  const nameOf = async (id) => ((await User.findById(id, 'displayName')) || {}).displayName || 'Traveler';
  const changed = (d) => io.to(`dest:${d}`).emit('room_changed', { destination: d });
  const post = (destination, senderId, senderName, type, message, data) =>
    GroupMessage.create({ destination, senderId, senderName, type, message, data });
  const fail = (res) => (e) => { console.error(e); res.status(500).json({ error: 'Room action failed' }); };
  const memberIds = async (d) => (await GroupMessage.distinct('senderId', { destination: d })).map(String);

  function settle(expenses) {
    const bal = {};
    for (const e of expenses) {
      const { amount, paidBy, split } = e.data;
      bal[paidBy] = (bal[paidBy] || 0) + amount;
      for (const id of split) bal[id] = (bal[id] || 0) - amount / split.length;
    }
    const plus = [], minus = [], out = [];
    for (const [id, v] of Object.entries(bal)) if (v > 0.5) plus.push([id, v]); else if (v < -0.5) minus.push([id, -v]);
    let i = 0, j = 0;
    while (i < minus.length && j < plus.length) {
      const x = Math.min(minus[i][1], plus[j][1]);
      out.push({ from: minus[i][0], to: plus[j][0], amount: Math.round(x) });
      minus[i][1] -= x; plus[j][1] -= x;
      if (minus[i][1] < 0.5) i++;
      if (plus[j][1] < 0.5) j++;
    }
    return out;
  }

  app.get('/api/rooms/:destination/info', auth, async (req, res) => {
    try {
      const d = room(req.params.destination);
      if (!(await GroupMessage.exists({ destination: d, senderId: req.userId }))) return res.status(403).json({ error: 'Join the room first' });
      const trips = (await Trip.find()).filter(t => room(t.destination) === d);
      const ids = [...new Set([...await memberIds(d), String(req.userId)])];
      const users = await User.find({ _id: { $in: ids } }, 'displayName');
      const names = Object.fromEntries(users.map(u => [String(u._id), u.displayName || 'Traveler']));
      const starts = trips.map(t => t.travelDates.start).filter(Boolean).sort((a, b) => a - b);
      const ends = trips.map(t => t.travelDates.end).filter(Boolean).sort((a, b) => b - a);
      const expenses = await GroupMessage.find({ destination: d, type: 'expense' });
      res.json({ me: String(req.userId), names, from: starts[0] || null, to: ends[0] || null,
        budget: trips.reduce((s, t) => s + (t.budget || 0), 0),
        owes: settle(expenses).map(o => ({ from: names[o.from] || 'Traveler', to: names[o.to] || 'Traveler', amount: o.amount })) });
    } catch (e) { fail(res)(e); }
  });

  app.post('/api/rooms/:destination/join', auth, async (req, res) => {
    try {
      const d = room(req.params.destination);
      if (!(await GroupMessage.exists({ destination: d, senderId: req.userId }))) {
        const n = await nameOf(req.userId);
        await post(d, req.userId, n, 'system', `${n} joined`);
        changed(d);
      }
      res.json({ message: 'ok' });
    } catch (e) { fail(res)(e); }
  });

  app.post('/api/rooms/:destination/items', auth, async (req, res) => {
    try {
      const d = room(req.params.destination), { type, data = {} } = req.body;
      if (!(await GroupMessage.exists({ destination: d, senderId: req.userId }))) return res.status(403).json({ error: 'Join the room first' });
      const n = await nameOf(req.userId);
      let text, body, notice;
      if (type === 'expense') {
        const amount = Number(data.amount), title = clean(data.title);
        const members = [...new Set([...await memberIds(d), String(req.userId)])];
        const members = [...new Set([...await memberIds(d), String(req.userId)])];
        text = title; notice = `${n} added expense ₹${amount}`;
        const members = [...new Set([...await memberIds(d), String(req.userId)])];
        const split = [...new Set((Array.isArray(data.split) ? data.split : members).map(String))].filter(id => members.includes(id));
        if (!title || !(amount > 0 && amount < 1e7) || !split.length || !members.includes(String(data.paidBy))) return res.status(400).json({ error: 'Check the title, amount, payer and members' });
        body = { title, amount, paidBy: String(data.paidBy), paidName: await nameOf(data.paidBy), split };
      } else if (type === 'poll') {
        const options = (data.options || []).map(o => clean(o, 40)).filter(Boolean).slice(0, 4);
        text = clean(data.question);
        if (!text || options.length < 2) return res.status(400).json({ error: 'A poll needs a question and 2 to 4 options' });
        body = { options, votes: {} }; notice = 'Poll created';
      } else if (type === 'checklist') {
        const items = (data.items || []).map(o => clean(o, 40)).filter(Boolean).slice(0, 20);
        if (!items.length) return res.status(400).json({ error: 'Add at least one item' });
        text = 'Packing list'; body = { items: items.map(t => ({ t, done: false })) };
      } else if (type === 'meetup') {
        text = clean(data.place); body = { time: clean(data.time, 40) };
        if (!text || !body.time) return res.status(400).json({ error: 'Place and time are required' });
      } else return res.status(400).json({ error: 'Unknown type' });
      await post(d, req.userId, n, type, text, body);
      if (notice) await post(d, req.userId, n, 'system', notice);
      changed(d);
      res.json({ message: 'Added' });
    } catch (e) { fail(res)(e); }
  });

  app.post('/api/rooms/items/:id/act', auth, async (req, res) => {
    try {
      const m = await GroupMessage.findById(req.params.id), k = Number(req.body.index);
      if (m && !(await GroupMessage.exists({ destination: m.destination, senderId: req.userId }))) return res.status(403).json({ error: 'Join the room first' });
      if (m && m.type === 'poll' && m.data.options[k] !== undefined) {
        m.data = { ...m.data, votes: { ...m.data.votes, [req.userId]: k } };
      } else if (m && m.type === 'checklist' && m.data.items[k]) {
        m.data.items[k].done = !m.data.items[k].done;
      } else return res.status(404).json({ error: 'Item not found' });
      m.markModified('data'); await m.save(); changed(m.destination);
      res.json({ message: 'ok' });
    } catch (e) { fail(res)(e); }
  });
};
